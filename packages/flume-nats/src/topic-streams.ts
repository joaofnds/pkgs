import {
	BrokerResource,
	BrokerSetting,
	RetentionStrategy,
	SubscriptionAddress,
	Topic,
	TopicDeclaration,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import {
	DiscardPolicy,
	RetentionPolicy,
	StreamConfig,
} from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import { AnsweredRequests } from "./answered-requests";
import { declaredSubscriptions } from "./declared-subscriptions";
import { JetStreamSession } from "./jetstream-session";
import {
	gapRecordSubject,
	lossRecordSubject,
	parkingStreamName,
	redriveStreamName,
	TOPOLOGY_STREAM,
	topicStreamName,
	topicSubject,
} from "./nats-names";
import { RecordStream } from "./record-stream";
import { StreamReplicas } from "./stream-replicas";

const UNLIMITED = -1;

const TOPIC_STREAM_FIELDS = [
	"retention",
	"discard",
	"max_msgs",
	"max_bytes",
	"max_age",
	"num_replicas",
	"duplicate_window",
] as const;

type TopicStreamSettings = Pick<
	StreamConfig,
	(typeof TOPIC_STREAM_FIELDS)[number]
>;

const RETENTION_POLICY: Readonly<Record<RetentionStrategy, RetentionPolicy>> = {
	untilAcknowledged: RetentionPolicy.Interest,
	window: RetentionPolicy.Limits,
};

export class TopicStreams {
	constructor(
		private readonly session: () => JetStreamSession,
		private readonly requests: AnsweredRequests,
		private readonly replicas: StreamReplicas,
		private readonly record: RecordStream,
	) {}

	async length(topic: Topic): Promise<number> {
		const { manager, state } = this.session();
		if (!state.connected) throw new TopologyReadRefusedError("disconnected");

		const info = await this.requests.unlessMissing(() =>
			manager.streams.info(topicStreamName(topic)),
		);

		return info?.state.messages ?? 0;
	}

	async inspect(declaration: TopicDeclaration): Promise<BrokerResource> {
		const { streams } = this.session().manager;
		const info = await this.requests.unlessMissing(() =>
			streams.info(topicStreamName(declaration.topic)),
		);
		if (info === undefined) return { kind: "absent" };

		const settings = this.settings(declaration, info.config);
		const record = await this.record.info();
		if (record === undefined) return { kind: "present", settings };

		return {
			kind: "present",
			settings: [...settings, ...this.replicas.missing("record", record)],
		};
	}

	async create(declaration: TopicDeclaration): Promise<void> {
		await this.requests.ensure(() =>
			this.session().manager.streams.add({
				name: topicStreamName(declaration.topic),
				subjects: [topicSubject(declaration.topic)],
				...this.config(declaration),
			}),
		);
	}

	async reconcile(declaration: TopicDeclaration): Promise<void> {
		const { streams } = this.session().manager;
		const name = topicStreamName(declaration.topic);
		const info = await this.requests.unlessMissing(() => streams.info(name));
		if (info === undefined) return;

		await this.requests.send(() =>
			streams.update(name, { ...info.config, ...this.config(declaration) }),
		);
		await this.replicas.raise(TOPOLOGY_STREAM);
	}

	subscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		const { manager } = this.session();

		return this.requests.send(() => declaredSubscriptions(manager, topic));
	}

	async delete(topic: Topic): Promise<void> {
		const { streams } = this.session().manager;

		for (const stream of [
			topicStreamName(topic),
			parkingStreamName(topic),
			redriveStreamName(topic),
		])
			await this.requests.unlessMissing(() => streams.delete(stream));

		for (const filter of [gapRecordSubject(topic), lossRecordSubject(topic)])
			await this.requests.unlessMissing(() =>
				streams.purge(TOPOLOGY_STREAM, { filter }),
			);
	}

	private settings(
		declaration: TopicDeclaration,
		actual: StreamConfig,
	): readonly BrokerSetting[] {
		const declared = this.config(declaration);

		return TOPIC_STREAM_FIELDS.map((field) => ({
			field,
			declared: declared[field],
			actual: actual[field],
		}));
	}

	private config({
		retention,
		deduplicationWindowMs,
	}: TopicDeclaration): TopicStreamSettings {
		return {
			retention: RETENTION_POLICY[retention.strategy],
			discard: DiscardPolicy.New,
			max_msgs: retention.maxEntries ?? UNLIMITED,
			max_bytes: retention.maxBytes ?? UNLIMITED,
			max_age: 0,
			num_replicas: this.replicas.declared,
			duplicate_window: nanos(deduplicationWindowMs),
		};
	}
}
