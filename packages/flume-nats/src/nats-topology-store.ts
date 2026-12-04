import {
	BrokerResource,
	Bytes,
	StoredEntry,
	Subscription,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import {
	AckPolicy,
	DeliverPolicy,
	DiscardPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamClient,
	JetStreamManager,
	RetentionPolicy,
} from "@nats-io/jetstream";
import { nanos } from "@nats-io/transport-node";
import {
	consumerName,
	subscriptionEntrySubject,
	TOPOLOGY_STREAM,
	topicEntrySubject,
	topicStreamName,
	topicSubject,
} from "./nats-names";
import { ServerTimeMissingError } from "./server-time-missing-error";

const ABSENT: BrokerResource = { kind: "absent" };
const PRESENT: BrokerResource = { kind: "present", settings: [] };

export interface JetStreamSession {
	readonly manager: JetStreamManager;
	readonly client: JetStreamClient;
}

export class NatsTopologyStore implements TopologyStore {
	constructor(private readonly session: () => JetStreamSession) {}

	async serverTime(): Promise<number> {
		const info = await this.session().manager.streams.add({
			name: TOPOLOGY_STREAM,
			subjects: [`${TOPOLOGY_STREAM}.>`],
			max_msgs_per_subject: 1,
			discard: DiscardPolicy.New,
			allow_direct: true,
		});
		if (info.ts === undefined)
			throw new ServerTimeMissingError(TOPOLOGY_STREAM);
		return Date.parse(info.ts);
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		const stored = await this.session().manager.streams.getMessage(
			TOPOLOGY_STREAM,
			{ last_by_subj: entrySubject(address) },
		);
		if (stored === null) return { kind: "absent" };

		return { kind: "present", bytes: stored.data };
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
			if (
				!(cause instanceof JetStreamApiError) ||
				cause.code !== JetStreamApiCodes.StreamWrongLastSequence
			)
				throw cause;
		}
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		try {
			await this.session().manager.streams.info(
				topicStreamName(declaration.topic),
			);
			return PRESENT;
		} catch (cause) {
			if (isMissing(cause)) return ABSENT;
			throw cause;
		}
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		await this.session().manager.streams.add({
			name: topicStreamName(declaration.topic),
			subjects: [topicSubject(declaration.topic)],
			retention: RetentionPolicy.Interest,
			discard: DiscardPolicy.New,
			allow_direct: true,
		});
	}

	async inspectPosition(subscription: Subscription): Promise<BrokerResource> {
		try {
			await this.session().manager.consumers.info(
				topicStreamName(subscription.topic),
				consumerName(subscription),
			);
			return PRESENT;
		} catch (cause) {
			if (isMissing(cause)) return ABSENT;
			throw cause;
		}
	}

	async createPosition(subscription: Subscription): Promise<void> {
		await this.session().manager.consumers.add(
			topicStreamName(subscription.topic),
			{
				durable_name: consumerName(subscription),
				ack_policy: AckPolicy.Explicit,
				ack_wait: nanos(subscription.leaseMs),
				deliver_policy: DeliverPolicy.New,
				max_deliver: -1,
			},
		);
	}
}

function entrySubject(address: TopologyEntryAddress): string {
	if (address.kind === "topic") return topicEntrySubject(address.topic);

	return subscriptionEntrySubject(address.subscription);
}

function isMissing(cause: unknown): boolean {
	return (
		cause instanceof JetStreamApiError &&
		(cause.code === JetStreamApiCodes.StreamNotFound ||
			cause.code === JetStreamApiCodes.ConsumerNotFound)
	);
}
