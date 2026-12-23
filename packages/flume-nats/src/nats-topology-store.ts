import {
	BrokerResource,
	Bytes,
	DeliveryMode,
	EntryAt,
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
import { StreamReplicas } from "./stream-replicas";
import { TopicConsumers } from "./topic-consumers";
import { TopicStreams } from "./topic-streams";
import { topologyRead, topologyWrite } from "./topology-refusal";

export class NatsTopologyStore implements TopologyStore {
	readonly capsTopicBytes = true;
	readonly capsTopicEntries = true;

	private readonly session: () => JetStreamSession;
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

		this.session = session;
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

	serverTime(): Promise<number> {
		return this.reading(() => this.record.serverTime());
	}

	readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		return this.reading(() => this.record.read(address));
	}

	createEntry(address: TopologyEntryAddress, entryAt: EntryAt): Promise<Bytes> {
		return topologyWrite(() => this.record.create(address, entryAt));
	}

	replaceEntry(
		address: TopologyEntryAddress,
		replacement: EntryReplacement,
	): Promise<boolean> {
		return topologyWrite(() => this.record.replace(address, replacement));
	}

	topicLength(topic: Topic): Promise<number> {
		return this.reading(() => this.topics.length(topic));
	}

	inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		return this.reading(() => this.topics.inspect(declaration));
	}

	createTopic(declaration: TopicDeclaration): Promise<void> {
		return topologyWrite(() => this.topics.create(declaration));
	}

	reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		return topologyWrite(() => this.topics.reconcile(declaration));
	}

	listSubscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		return this.reading(() => this.topics.subscriptions(topic));
	}

	deleteTopic(topic: Topic): Promise<void> {
		return topologyWrite(() => this.topics.delete(topic));
	}

	inspectPosition(subscription: Subscription): Promise<PositionResource> {
		return this.reading(() =>
			subscription.delivery === DeliveryMode.Broadcast
				? this.broadcast.inspect(subscription)
				: this.competing.inspect(subscription),
		);
	}

	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		return topologyWrite(() =>
			subscription.delivery === DeliveryMode.Broadcast
				? this.broadcast.create(subscription)
				: this.competing.create(subscription, start),
		);
	}

	async reconcilePosition(subscription: Subscription): Promise<void> {
		if (subscription.delivery === DeliveryMode.Broadcast) return;

		await topologyWrite(() => this.competing.reconcile(subscription));
	}

	deletePosition(subscription: SubscriptionAddress): Promise<void> {
		return topologyWrite(async () => {
			await this.consumers.deleteAll(subscription);
			await this.competing.deleteMoved(subscription);
		});
	}

	deleteOwnPosition(subscription: Subscription): Promise<void> {
		return topologyWrite(() => this.broadcast.delete(subscription));
	}

	private async reading<T>(read: () => Promise<T>): Promise<T> {
		return topologyRead(this.session().state, read);
	}
}
