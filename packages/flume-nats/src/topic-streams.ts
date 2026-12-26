import { RetentionStrategy, Topic } from "@joaofnds/flume";
import {
	BrokerResource,
	BrokerSetting,
	PresentTopic,
	SubscriptionAddress,
	TopicDeclaration,
} from "@joaofnds/flume/adapter";
import {
	DiscardPolicy,
	RetentionPolicy,
	StreamConfig,
	StreamInfo,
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
	topicStreamName,
	topicSubject,
	TOPOLOGY_STREAM,
} from "./nats-names";
import { RecordStream } from "./record-stream";
import { SharedStreams } from "./shared-streams";
import { UNLIMITED } from "./unlimited";

const TOPIC_STREAM_FIELDS = [
	"storage",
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
		private readonly shared: SharedStreams,
		private readonly record: RecordStream,
	) {}

	async length(topic: Topic): Promise<number> {
		const info = await this.requests.maybeMissing(() =>
			this.session().manager.streams.info(topicStreamName(topic)),
		);
		return info?.state.messages ?? 0;
	}

	async inspect(declaration: TopicDeclaration): Promise<BrokerResource> {
		const session = this.session();
		const info = await this.requests.maybeMissing(() =>
			session.manager.streams.info(topicStreamName(declaration.topic)),
		);
		if (info === undefined) return { kind: "absent" };

		return this.present(declaration, info);
	}

	async create(declaration: TopicDeclaration): Promise<PresentTopic> {
		const session = this.session();
		const name = topicStreamName(declaration.topic);
		const info = await this.requests.ensureExists({
			create: () =>
				session.manager.streams.add({
					name,
					subjects: [topicSubject(declaration.topic)],
					...this.config(declaration),
				}),
			read: () => session.manager.streams.info(name),
			lost: ["messages"],
		});

		return this.present(declaration, info);
	}

	async reconcile(declaration: TopicDeclaration): Promise<void> {
		const session = this.session();
		const updated = await this.requests.maybeMissing(() =>
			session.manager.streams.update(
				topicStreamName(declaration.topic),
				this.config(declaration),
			),
		);
		if (updated === undefined) return;

		await this.shared.reconcile(TOPOLOGY_STREAM);
	}

	subscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		const session = this.session();
		return this.requests.send(() =>
			declaredSubscriptions(session.manager, topic),
		);
	}

	async delete(topic: Topic): Promise<void> {
		const session = this.session();

		for (const stream of [
			topicStreamName(topic),
			parkingStreamName(topic),
			redriveStreamName(topic),
		]) {
			await this.requests.maybeMissing(() =>
				session.manager.streams.delete(stream),
			);
		}

		for (const filter of [gapRecordSubject(topic), lossRecordSubject(topic)]) {
			await this.requests.maybeMissing(() =>
				session.manager.streams.purge(TOPOLOGY_STREAM, { filter }),
			);
		}
	}

	private async present(
		declaration: TopicDeclaration,
		{ config }: StreamInfo,
	): Promise<PresentTopic> {
		const settings = this.settings(declaration, config);
		const record = await this.record.maybeInfo();
		if (record === undefined) return { kind: "present", settings };

		return {
			kind: "present",
			settings: [...settings, ...this.shared.drift("record", record)],
		};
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
			...this.shared.created,
			retention: RETENTION_POLICY[retention.strategy],
			discard: DiscardPolicy.New,
			max_msgs: retention.maxEntries ?? UNLIMITED,
			max_bytes: retention.maxBytes ?? UNLIMITED,
			max_age: 0,
			duplicate_window: nanos(deduplicationWindowMs),
		};
	}
}
