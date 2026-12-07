import {
	BrokerResource,
	BrokerSetting,
	Bytes,
	broadcastThresholdMs,
	DeliveryMode,
	EntryReplacement,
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
	JetStreamApiError,
	JetStreamClient,
	JetStreamManager,
	RetentionPolicy,
	StreamConfig,
	StreamInfo,
} from "@nats-io/jetstream";
import { millis, nanos } from "@nats-io/transport-node";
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
	subscriptionEntriesFilter,
	subscriptionEntrySubject,
	subscriptionOfEntrySubject,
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
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
	readonly state: { readonly connected: boolean };
}

export class NatsTopologyStore implements TopologyStore {
	readonly capsTopicBytes = true;
	readonly capsTopicEntries = true;

	constructor(
		private readonly session: () => JetStreamSession,
		private readonly replicas: number,
		private readonly instanceId: string,
	) {}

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

		return readStoredEntry(session.manager, entrySubject(address));
	}

	async topicLength(topic: Topic): Promise<number> {
		const session = this.session();
		if (!session.state.connected)
			throw new TopologyReadRefusedError("disconnected");

		const info = await unlessMissing(() =>
			session.manager.streams.info(topicStreamName(topic)),
		);
		return info?.state.messages ?? 0;
	}

	async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		try {
			await this.session().client.publish(entrySubject(address), entry, {
				expect: { lastSubjectSequence: 0 },
			});
		} catch (cause) {
			if (!isLostWrite(cause)) throw cause;
		}
	}

	async replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		const subject = entrySubject(address);
		const stored = await this.session().manager.streams.getMessage(
			TOPOLOGY_STREAM,
			{ last_by_subj: subject },
		);
		if (stored === null || Buffer.compare(stored.data, current) !== 0)
			return false;

		try {
			await this.session().client.publish(subject, next, {
				expect: { lastSubjectSequence: stored.seq },
			});
			return true;
		} catch (cause) {
			if (isLostWrite(cause)) return false;
			throw cause;
		}
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		try {
			const { config } = await this.session().manager.streams.info(
				topicStreamName(declaration.topic),
			);
			return {
				kind: "present",
				settings: topicStreamSettings(declaration, this.replicas, config),
			};
		} catch (cause) {
			if (isMissing(cause)) return ABSENT;
			throw cause;
		}
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		try {
			await this.session().manager.streams.add({
				name: topicStreamName(declaration.topic),
				subjects: [topicSubject(declaration.topic)],
				...topicStreamConfig(declaration, this.replicas),
			});
		} catch (cause) {
			if (!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
		}
	}

	async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		const { manager } = this.session();
		const name = topicStreamName(declaration.topic);
		const info = await unlessMissing(() => manager.streams.info(name));
		if (info === undefined) return;

		await manager.streams.update(name, {
			...info.config,
			...topicStreamConfig(declaration, this.replicas),
		});
	}

	async inspectPosition(subscription: Subscription): Promise<PositionResource> {
		if (subscription.delivery === DeliveryMode.Broadcast)
			return this.inspectBroadcastPosition(subscription);

		const { manager } = this.session();
		const position = await unlessMissing(() =>
			manager.consumers.info(
				topicStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
		const parking = await unlessMissing(() =>
			manager.streams.info(parkingStreamName(subscription.topic)),
		);
		const redrive = await unlessMissing(() =>
			manager.consumers.info(
				redriveStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
		if (position === undefined || redrive === undefined)
			return {
				kind: "absent",
				lost: parking === undefined ? ["messages", "parking"] : ["messages"],
			};
		if (parking === undefined) return { kind: "absent", lost: ["parking"] };

		const settings = [
			...positionSettings("", subscription, position.config),
			...positionSettings("redrive.", subscription, redrive.config),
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
		const position = await unlessMissing(() =>
			this.session().manager.consumers.info(
				topicStreamName(subscription.topic),
				positionName(subscription, this.instanceId),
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

		try {
			await this.session().manager.consumers.add(
				topicStreamName(subscription.topic),
				{
					durable_name: consumerName(subscription),
					ack_policy: AckPolicy.Explicit,
					ack_wait: ackWait(subscription),
					deliver_policy: DELIVER_POLICY[start],
					max_deliver: -1,
					max_ack_pending: UNLIMITED_ACK_PENDING,
				},
			);
		} catch (cause) {
			if (isApiError(cause, JetStreamApiCodes.StreamNotFound))
				throw new TopologyLostError(cause);
			if (!isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
		}

		await this.createParking(subscription.topic);
		await this.createRedriveRoute(subscription);
	}

	private async createBroadcastPosition(
		subscription: Subscription,
	): Promise<void> {
		try {
			await this.session().manager.consumers.add(
				topicStreamName(subscription.topic),
				{
					durable_name: positionName(subscription, this.instanceId),
					ack_policy: AckPolicy.Explicit,
					ack_wait: ackWait(subscription),
					deliver_policy: DeliverPolicy.New,
					max_deliver: -1,
					max_ack_pending: UNLIMITED_ACK_PENDING,
					inactive_threshold: nanos(broadcastThresholdMs(subscription.leaseMs)),
				},
			);
		} catch (cause) {
			if (isApiError(cause, JetStreamApiCodes.StreamNotFound))
				throw new TopologyLostError(cause);
			if (!isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
		}
	}

	private async createRedriveRoute(subscription: Subscription): Promise<void> {
		const { manager } = this.session();
		const stream = redriveStreamName(subscription.topic);
		try {
			await manager.streams.add({
				name: stream,
				subjects: [redriveSubjects(subscription.topic)],
				retention: RetentionPolicy.Workqueue,
				duplicate_window: MOVE_DUPLICATE_WINDOW,
				num_replicas: this.replicas,
			});
		} catch (cause) {
			if (!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
		}

		try {
			await manager.consumers.add(stream, {
				durable_name: consumerName(subscription),
				filter_subject: redriveSubject(subscription),
				ack_policy: AckPolicy.Explicit,
				ack_wait: ackWait(subscription),
				deliver_policy: DeliverPolicy.All,
				max_deliver: -1,
				max_ack_pending: UNLIMITED_ACK_PENDING,
			});
		} catch (cause) {
			if (!isApiError(cause, CONSUMER_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
		}
	}

	private async createParking(topic: Topic): Promise<void> {
		try {
			await this.session().manager.streams.add({
				name: parkingStreamName(topic),
				subjects: [parkingSubjects(topic)],
				duplicate_window: MOVE_DUPLICATE_WINDOW,
				num_replicas: this.replicas,
			});
		} catch (cause) {
			if (!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
		}
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		const { state } = await this.session().manager.streams.info(
			TOPOLOGY_STREAM,
			{ subjects_filter: subscriptionEntriesFilter(topic) },
		);

		return Object.keys(state.subjects ?? {}).flatMap(
			(subject) => subscriptionOfEntrySubject(topic, subject) ?? [],
		);
	}

	async deleteTopic(topic: Topic): Promise<void> {
		const { manager } = this.session();
		await ignoringMissing(() => manager.streams.delete(topicStreamName(topic)));
		await ignoringMissing(() =>
			manager.streams.delete(parkingStreamName(topic)),
		);
		await ignoringMissing(() =>
			manager.streams.delete(redriveStreamName(topic)),
		);
		await ignoringMissing(() =>
			manager.streams.purge(TOPOLOGY_STREAM, {
				filter: gapRecordSubject(topic),
			}),
		);
		await ignoringMissing(() =>
			manager.streams.purge(TOPOLOGY_STREAM, {
				filter: lossRecordSubject(topic),
			}),
		);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		const { manager } = this.session();
		const stream = topicStreamName(subscription.topic);
		for (const consumer of await this.positionConsumers(subscription))
			await ignoringMissing(() => manager.consumers.delete(stream, consumer));
		await ignoringMissing(() =>
			manager.streams.purge(parkingStreamName(subscription.topic), {
				filter: parkingSubject(subscription),
			}),
		);
		await ignoringMissing(() =>
			manager.consumers.delete(
				redriveStreamName(subscription.topic),
				consumerName(subscription),
			),
		);
		await ignoringMissing(() =>
			manager.streams.purge(redriveStreamName(subscription.topic), {
				filter: redriveSubject(subscription),
			}),
		);
	}

	/** The subscription's competing consumer and the broadcast consumer of each instance that reads it, whether or not that instance still runs. */
	private async positionConsumers(
		subscription: SubscriptionAddress,
	): Promise<string[]> {
		const shared = consumerName(subscription);
		const consumers = [shared];
		try {
			for await (const { name } of this.session().manager.consumers.list(
				topicStreamName(subscription.topic),
			))
				if (
					name !== shared &&
					subscriptionOfPosition(subscription.topic, name)?.key() ===
						subscription.key()
				)
					consumers.push(name);
		} catch (cause) {
			if (!isMissing(cause)) throw cause;
		}

		return consumers;
	}

	/** Deletes this instance's own position of a broadcast subscription, which no other instance reads. */
	async deleteOwnPosition(subscription: Subscription): Promise<void> {
		await ignoringMissing(() =>
			this.session().manager.consumers.delete(
				topicStreamName(subscription.topic),
				positionName(subscription, this.instanceId),
			),
		);
	}

	private async recordStream(): Promise<StreamInfo> {
		const { manager } = this.session();
		try {
			return await manager.streams.info(TOPOLOGY_STREAM);
		} catch (cause) {
			if (!isMissing(cause)) throw cause;
		}

		try {
			return await manager.streams.add({
				name: TOPOLOGY_STREAM,
				subjects: [`${TOPOLOGY_STREAM}.>`],
				max_msgs_per_subject: 1,
				discard: DiscardPolicy.New,
				num_replicas: this.replicas,
			});
		} catch (cause) {
			if (!isApiError(cause, STREAM_EXISTS_WITH_OTHER_SETTINGS)) throw cause;
			return manager.streams.info(TOPOLOGY_STREAM);
		}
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

function isMissing(cause: unknown): boolean {
	return (
		isApiError(cause, JetStreamApiCodes.StreamNotFound) ||
		isApiError(cause, JetStreamApiCodes.ConsumerNotFound)
	);
}

async function unlessMissing<T>(
	read: () => Promise<T>,
): Promise<T | undefined> {
	try {
		return await read();
	} catch (cause) {
		if (isMissing(cause)) return undefined;
		throw cause;
	}
}

async function ignoringMissing(remove: () => Promise<unknown>): Promise<void> {
	try {
		await remove();
	} catch (cause) {
		if (!isMissing(cause)) throw cause;
	}
}

function isLostWrite(cause: unknown): boolean {
	return isApiError(cause, JetStreamApiCodes.StreamWrongLastSequence);
}

function isApiError(cause: unknown, code: number): boolean {
	return cause instanceof JetStreamApiError && cause.code === code;
}
