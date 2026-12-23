import {
	BrokerResource,
	Bytes,
	DeliveryMode,
	EntryReplacement,
	FlumeInstance,
	PositionResource,
	StoredEntry,
	Subscription,
	SubscriptionAddress,
	SubscriptionStart,
	Topic,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { AnsweredRequests } from "./answered-requests";
import { BroadcastPositions } from "./broadcast-positions";
import { CompetingPositions } from "./competing-positions";
import { JetStreamSession } from "./jetstream-session";
import { RecordStream } from "./record-stream";
import { serverTimeMs } from "./server-time";
import { StreamReplicas } from "./stream-replicas";
import { TopicConsumers } from "./topic-consumers";
import { TopicStreams } from "./topic-streams";

export class NatsTopologyStore implements TopologyStore {
	readonly capsTopicBytes = true;
	readonly capsTopicEntries = true;

	private readonly record: RecordStream;
	private readonly topics: TopicStreams;
	private readonly consumers: TopicConsumers;
	private readonly competing: CompetingPositions;
	private readonly broadcast: BroadcastPositions;

	constructor({
		session,
		replicas,
		instance,
	}: {
		readonly session: () => JetStreamSession;
		readonly replicas: number;
		readonly instance: Pick<FlumeInstance, "id" | "clock" | "random">;
	}) {
		const requests = new AnsweredRequests(instance);
		const shared = new StreamReplicas(session, requests, replicas);

		this.record = new RecordStream(session, requests, replicas);
		this.topics = new TopicStreams(session, requests, shared, this.record);
		this.consumers = new TopicConsumers(session, requests);
		this.competing = new CompetingPositions(
			session,
			requests,
			this.consumers,
			shared,
		);
		this.broadcast = new BroadcastPositions(
			session,
			this.consumers,
			instance.id,
		);
	}

	async serverTime(): Promise<number> {
		return serverTimeMs(await this.record.info());
	}

	readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		return this.record.read(address);
	}

	createEntry(address: TopologyEntryAddress, entry: Bytes): Promise<void> {
		return this.record.create(address, entry);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		replacement: EntryReplacement,
	): Promise<boolean> {
		return this.record.replace(address, replacement);
	}

	topicLength(topic: Topic): Promise<number> {
		return this.topics.length(topic);
	}

	inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		return this.topics.inspect(declaration);
	}

	createTopic(declaration: TopicDeclaration): Promise<void> {
		return this.topics.create(declaration);
	}

	reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		return this.topics.reconcile(declaration);
	}

	listSubscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		return this.topics.subscriptions(topic);
	}

	deleteTopic(topic: Topic): Promise<void> {
		return this.topics.delete(topic);
	}

	inspectPosition(subscription: Subscription): Promise<PositionResource> {
		return subscription.delivery === DeliveryMode.Broadcast
			? this.broadcast.inspect(subscription)
			: this.competing.inspect(subscription);
	}

	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		return subscription.delivery === DeliveryMode.Broadcast
			? this.broadcast.create(subscription)
			: this.competing.create(subscription, start);
	}

	async reconcilePosition(subscription: Subscription): Promise<void> {
		if (subscription.delivery === DeliveryMode.Broadcast) return;

		await this.competing.reconcile(subscription);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		await this.consumers.deleteAll(subscription);
		await this.competing.deleteMoved(subscription);
	}

	/** Deletes this instance's own position of a broadcast subscription, which no other instance reads. */
	deleteOwnPosition(subscription: Subscription): Promise<void> {
		return this.broadcast.delete(subscription);
	}
}
