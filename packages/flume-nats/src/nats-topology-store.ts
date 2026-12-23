import {
	BrokerResource,
	BrokerSetting,
	Bytes,
	broadcastThresholdMs,
	DeliveryMode,
	EntryReplacement,
	FlumeInstance,
	MAX_LEASE_MS,
	PositionResource,
	RetentionStrategy,
	StoredEntry,
	Subscription,
	SubscriptionAddress,
	SubscriptionStart,
	Topic,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyStore,
} from "@joaofnds/flume";
import {
	AckPolicy,
	ConsumerConfig,
	DeliverPolicy,
	DiscardPolicy,
	JetStreamApiCodes,
	JetStreamClient,
	JetStreamManager,
	RetentionPolicy,
	StreamConfig,
	StreamInfo,
} from "@nats-io/jetstream";
import { millis, NatsConnection, nanos } from "@nats-io/transport-node";
import { declaredSubscriptions } from "./declared-subscriptions";
import {
	isApiError,
	isLostWrite,
	unlessMissing,
	untilAnswered,
} from "./jetstream-answers";
import { listedConsumers } from "./listed-consumers";
import {
	consumerName,
	gapRecordSubject,
	lossRecordSubject,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	positionName,
	redriveStreamName,
	redriveSubject,
	redriveSubjects,
	subscriptionEntrySubject,
	subscriptionOfPosition,
	TOPOLOGY_STREAM,
	topicEntrySubject,
	topicStreamName,
	topicSubject,
} from "./nats-names";
import { readStoredEntry } from "./read-stored-entry";
import { ServerTimeMissingError } from "./server-time-missing-error";

const ABSENT: BrokerResource = { kind: "absent" };
const UNSET = "unset";
const UNLIMITED = -1;
/** The server caps a consumer created without this at 1000 unacknowledged deliveries across every instance. */
const UNLIMITED_ACK_PENDING = -1;
const STREAM_EXISTS_WITH_OTHER_SETTINGS = 10058;
const CONSUMER_EXISTS_WITH_OTHER_SETTINGS = 10148;
/** Four of the longest lease, so a park or a redrive repeated after a crash within four leases of any subscription is dropped. */
const MOVE_DUPLICATE_WINDOW = nanos(4 * MAX_LEASE_MS);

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

const DELIVER_POLICY: Readonly<Record<SubscriptionStart, DeliverPolicy>> = {
	new: DeliverPolicy.New,
	retained: DeliverPolicy.All,
};

const RETENTION_POLICY: Readonly<Record<RetentionStrategy, RetentionPolicy>> = {
	untilAcknowledged: RetentionPolicy.Interest,
	window: RetentionPolicy.Limits,
};

export interface JetStreamSession {
	readonly connection: Pick<NatsConnection, "request">;
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
	readonly state: { readonly connected: boolean };
}

export class NatsTopologyStore implements TopologyStore {
	readonly capsTopicBytes = true;
	readonly capsTopicEntries = true;

	private readonly session: () => JetStreamSession;
	private readonly replicas: number;
	private readonly instance: Pick<FlumeInstance, "id" | "clock" | "random">;

	constructor(props: {
		readonly session: () => JetStreamSession;
		readonly replicas: number;
		readonly instance: Pick<FlumeInstance, "id" | "clock" | "random">;
	}) {
		this.session = props.session;
		this.replicas = props.replicas;
		this.instance = props.instance;
	}

	async serverTime(): Promise<number> {
		const info = await this.recordStream();
		if (info.ts === undefined)
			throw new ServerTimeMissingError(TOPOLOGY_STREAM);
		return Date.parse(info.ts);
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		const session = this.session();
		if (!session.state.connected)
			throw new TopologyReadRefusedError("disconnected");

		return this.answered(() =>
			readStoredEntry(session.manager, entrySubject(address)),
		);
	}

	async topicLength(topic: Topic): Promise<number> {
		const session = this.session();
		if (!session.state.connected)
			throw new TopologyReadRefusedError("disconnected");

		const info = await this.unlessMissing(() =>
			session.manager.streams.info(topicStreamName(topic)),
		);
		return info?.state.messages ?? 0;
	}

	async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		try {
			await this.answered(() =>
				this.session().client.publish(entrySubject(address), entry, {
					expect: { lastSubjectSequence: 0 },
				}),
			);
		} catch (cause) {
			if (!isLostWrite(cause)) throw cause;
		}
	}

	async replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const subject = entrySubject(address);
		const { manager, client } = this.session();
		const stored = await this.answered(() =>
			manager.streams.getMessage(TOPOLOGY_STREAM, { last_by_subj: subject }),
		);
		if (stored === null || Buffer.compare(stored.data, current) !== 0)
			return false;

		try {
			await this.answered(() =>
				client.publish(subject, next, {
					expect: { lastSubjectSequence: stored.seq },
				}),
			);
			return true;
		} catch (cause) {
			if (isLostWrite(cause)) return false;
			throw cause;
		}
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		const { manager } = this.session();
		const info = await this.unlessMissing(() =>
			manager.streams.info(topicStreamName(declaration.topic)),
		);
		if (info === undefined) return ABSENT;

		return {
			kind: "present",
			settings: [
				...topicStreamSettings(declaration, this.replicas, info.config),
				...this.missingReplicas("record.", await this.recordStream()),
			],
		};
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		await this.ensure(() =>
			this.session().manager.streams.add({
				name: topicStreamName(declaration.topic),
				subjects: [topicSubject(declaration.topic)],
				...topicStreamConfig(declaration, this.replicas),
			}),
		);
	}

	async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		const { manager } = this.session();
		const name = topicStreamName(declaration.topic);
		const info = await this.unlessMissing(() => manager.streams.info(name));
		if (info === undefined) return;

		await this.answered(() =>
			manager.streams.update(name, {
				...info.config,
				...topicStreamConfig(declaration, this.replicas),
			}),
		);
		await this.raiseReplicas(TOPOLOGY_STREAM);
	}

	async reconcilePosition(subscription: Subscription): Promise<void> {
		if (subscription.delivery === DeliveryMode.Broadcast) return;

		const { topic } = subscription;
		for (const stream of [topicStreamName(topic), redriveStreamName(topic)])
			await this.unlessMissing(() =>
				this.session().manager.consumers.update(
					stream,
					consumerName(subscription),
					{
						ack_wait: ackWait(subscription),
						max_ack_pending: UNLIMITED_ACK_PENDING,
					},
				),
			);
		await this.raiseReplicas(parkingStreamName(topic));
		await this.raiseReplicas(redriveStreamName(topic));
	}

	/** Services with other replica counts share the stream, so a reconcile raises its count and never lowers it. */
	private async raiseReplicas(stream: string): Promise<void> {
		const { manager } = this.session();
		const info = await this.unlessMissing(() => manager.streams.info(stream));
		if (info === undefined || info.config.num_replicas >= this.replicas) return;

		await this.answered(() =>
			manager.streams.update(stream, {
				...info.config,
				num_replicas: this.replicas,
			}),
		);
	}

	/** The replicas a stream several services share is short of, as a setting that drifted. A stream with more is no drift. */
	private missingReplicas(
		stream: "record." | "parking." | "redrive.",
		{ config }: StreamInfo,
	): readonly BrokerSetting[] {
		if (config.num_replicas >= this.replicas) return [];

		return [
			{
				field: `${stream}num_replicas`,
				declared: this.replicas,
				actual: config.num_replicas,
			},
		];
	}

	async inspectPosition(subscription: Subscription): Promise<PositionResource> {
		if (subscription.delivery === DeliveryMode.Broadcast)
			return this.inspectBroadcastPosition(subscription);

		const { manager } = this.session();
		const position = await this.unlessMissing(() =>
			manager.consumers.info(
				topicStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
		const parking = await this.unlessMissing(() =>
			manager.streams.info(parkingStreamName(subscription.topic)),
		);
		const redrive = await this.unlessMissing(() =>
			manager.consumers.info(
				redriveStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
		const redriveStream = await this.unlessMissing(() =>
			manager.streams.info(redriveStreamName(subscription.topic)),
		);
		if (
			position === undefined ||
			redrive === undefined ||
			redriveStream === undefined
		)
			return {
				kind: "absent",
				lost: parking === undefined ? ["messages", "parking"] : ["messages"],
			};
		if (parking === undefined) return { kind: "absent", lost: ["parking"] };

		const settings = [
			...positionSettings("", subscription, position.config),
			...positionSettings("redrive.", subscription, redrive.config),
			...this.missingReplicas("parking.", parking),
			...this.missingReplicas("redrive.", redriveStream),
		];
		const ackWaits = [position.config.ack_wait, redrive.config.ack_wait].filter(
			(ackWait) => ackWait !== undefined,
		);
		if (ackWaits.length === 0) return { kind: "present", settings };
		return {
			kind: "present",
			settings,
			leaseMs: millis(Math.min(...ackWaits)),
		};
	}

	private async inspectBroadcastPosition(
		subscription: Subscription,
	): Promise<PositionResource> {
		const position = await this.unlessMissing(() =>
			this.session().manager.consumers.info(
				topicStreamName(subscription.topic),
				positionName(subscription, this.instance.id),
			),
		);
		if (position === undefined) return { kind: "absent", lost: ["messages"] };

		const settings = positionSettings("", subscription, position.config);
		const { ack_wait } = position.config;
		if (ack_wait === undefined) return { kind: "present", settings };
		return { kind: "present", settings, leaseMs: millis(ack_wait) };
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		if (subscription.delivery === DeliveryMode.Broadcast)
			return this.createBroadcastPosition(subscription);

		await this.ensureTopicConsumer(subscription.topic, {
			durable_name: consumerName(subscription),
			ack_policy: AckPolicy.Explicit,
			ack_wait: ackWait(subscription),
			deliver_policy: DELIVER_POLICY[start],
			max_deliver: -1,
			max_ack_pending: UNLIMITED_ACK_PENDING,
		});

		await this.createParking(subscription.topic);
		await this.createRedriveRoute(subscription);
	}

	private createBroadcastPosition(subscription: Subscription): Promise<void> {
		return this.ensureTopicConsumer(subscription.topic, {
			durable_name: positionName(subscription, this.instance.id),
			ack_policy: AckPolicy.Explicit,
			ack_wait: ackWait(subscription),
			deliver_policy: DeliverPolicy.New,
			max_deliver: -1,
			max_ack_pending: UNLIMITED_ACK_PENDING,
			inactive_threshold: nanos(broadcastThresholdMs(subscription.leaseMs)),
		});
	}

	private async ensureTopicConsumer(
		topic: Topic,
		config: Partial<ConsumerConfig>,
	): Promise<void> {
		try {
			await this.ensure(() =>
				this.session().manager.consumers.add(topicStreamName(topic), config),
			);
		} catch (cause) {
			if (isApiError(cause, JetStreamApiCodes.StreamNotFound))
				throw new TopologyLostError(cause);
			throw cause;
		}
	}

	private async createRedriveRoute(subscription: Subscription): Promise<void> {
		const { manager } = this.session();
		const stream = redriveStreamName(subscription.topic);
		await this.ensure(() =>
			manager.streams.add({
				name: stream,
				subjects: [redriveSubjects(subscription.topic)],
				retention: RetentionPolicy.Workqueue,
				duplicate_window: MOVE_DUPLICATE_WINDOW,
				num_replicas: this.replicas,
			}),
		);
		await this.ensure(() =>
			manager.consumers.add(stream, {
				durable_name: consumerName(subscription),
				filter_subject: redriveSubject(subscription),
				ack_policy: AckPolicy.Explicit,
				ack_wait: ackWait(subscription),
				deliver_policy: DeliverPolicy.All,
				max_deliver: -1,
				max_ack_pending: UNLIMITED_ACK_PENDING,
			}),
		);
	}

	private async createParking(topic: Topic): Promise<void> {
		await this.ensure(() =>
			this.session().manager.streams.add({
				name: parkingStreamName(topic),
				subjects: [parkingSubjects(topic)],
				duplicate_window: MOVE_DUPLICATE_WINDOW,
				num_replicas: this.replicas,
			}),
		);
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		const { manager } = this.session();
		return this.answered(() => declaredSubscriptions(manager, topic));
	}

	async deleteTopic(topic: Topic): Promise<void> {
		const { manager } = this.session();
		await this.unlessMissing(() =>
			manager.streams.delete(topicStreamName(topic)),
		);
		await this.unlessMissing(() =>
			manager.streams.delete(parkingStreamName(topic)),
		);
		await this.unlessMissing(() =>
			manager.streams.delete(redriveStreamName(topic)),
		);
		await this.unlessMissing(() =>
			manager.streams.purge(TOPOLOGY_STREAM, {
				filter: gapRecordSubject(topic),
			}),
		);
		await this.unlessMissing(() =>
			manager.streams.purge(TOPOLOGY_STREAM, {
				filter: lossRecordSubject(topic),
			}),
		);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		const { manager } = this.session();
		const stream = topicStreamName(subscription.topic);
		for (const consumer of await this.positionConsumers(subscription))
			await this.unlessMissing(() =>
				manager.consumers.delete(stream, consumer),
			);
		await this.unlessMissing(() =>
			manager.streams.purge(parkingStreamName(subscription.topic), {
				filter: parkingSubject(subscription),
			}),
		);
		await this.unlessMissing(() =>
			manager.consumers.delete(
				redriveStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
		await this.unlessMissing(() =>
			manager.streams.purge(redriveStreamName(subscription.topic), {
				filter: redriveSubject(subscription),
			}),
		);
	}

	/** The subscription's competing consumer and the broadcast consumer of each instance that reads it, whether or not that instance still runs. */
	private async positionConsumers(
		subscription: SubscriptionAddress,
	): Promise<ReadonlySet<string>> {
		const { connection } = this.session();
		const listed = await this.unlessMissing(() =>
			listedConsumers(connection, topicStreamName(subscription.topic)),
		);

		const consumers = new Set([consumerName(subscription)]);
		for (const { name } of listed ?? [])
			if (
				subscriptionOfPosition(subscription.topic, name)?.key() ===
				subscription.key()
			)
				consumers.add(name);
		return consumers;
	}

	/** Deletes this instance's own position of a broadcast subscription, which no other instance reads. */
	async deleteOwnPosition(subscription: Subscription): Promise<void> {
		await unlessMissing(() =>
			this.session().manager.consumers.delete(
				topicStreamName(subscription.topic),
				positionName(subscription, this.instance.id),
			),
		);
	}

	/** Creates a stream or a consumer. One that is there already counts as created, whatever its settings. */
	private async ensure(create: () => Promise<unknown>): Promise<void> {
		try {
			await this.answered(create);
		} catch (cause) {
			if (
				!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS) &&
				!isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)
			)
				throw cause;
		}
	}

	/** What the request answers, none when it names a stream or a consumer that is gone. */
	private unlessMissing<T>(request: () => Promise<T>): Promise<T | undefined> {
		return unlessMissing(() => this.answered(request));
	}

	private answered<T>(request: () => Promise<T>): Promise<T> {
		return untilAnswered(request, this.instance);
	}

	private async recordStream(): Promise<StreamInfo> {
		const { manager } = this.session();
		const existing = await this.unlessMissing(() =>
			manager.streams.info(TOPOLOGY_STREAM),
		);
		if (existing !== undefined) return existing;

		await this.ensure(() =>
			manager.streams.add({
				name: TOPOLOGY_STREAM,
				subjects: [`${TOPOLOGY_STREAM}.>`],
				max_msgs_per_subject: 1,
				discard: DiscardPolicy.New,
				num_replicas: this.replicas,
			}),
		);
		return this.answered(() => manager.streams.info(TOPOLOGY_STREAM));
	}
}

function topicStreamConfig(
	declaration: TopicDeclaration,
	replicas: number,
): TopicStreamSettings {
	return {
		retention: RETENTION_POLICY[declaration.retention.strategy],
		discard: DiscardPolicy.New,
		max_msgs: declaration.retention.maxEntries ?? UNLIMITED,
		max_bytes: declaration.retention.maxBytes ?? UNLIMITED,
		max_age: 0,
		num_replicas: replicas,
		duplicate_window: nanos(declaration.deduplicationWindowMs),
	};
}

function topicStreamSettings(
	declaration: TopicDeclaration,
	replicas: number,
	actual: StreamConfig,
): readonly BrokerSetting[] {
	const declared = topicStreamConfig(declaration, replicas);

	return TOPIC_STREAM_FIELDS.map((field) => ({
		field,
		declared: declared[field],
		actual: actual[field],
	}));
}

function positionSettings(
	consumer: "" | "redrive.",
	subscription: Subscription,
	actual: ConsumerConfig,
): readonly BrokerSetting[] {
	return [
		{
			field: `${consumer}ack_wait`,
			declared: ackWait(subscription),
			actual: actual.ack_wait ?? UNSET,
		},
		{
			field: `${consumer}max_ack_pending`,
			declared: UNLIMITED_ACK_PENDING,
			actual: actual.max_ack_pending ?? UNSET,
		},
	];
}

function ackWait(subscription: Subscription): number {
	return nanos(subscription.leaseMs);
}

function entrySubject(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntrySubject(address.topic);

	return subscriptionEntrySubject(address.subscription);
}
