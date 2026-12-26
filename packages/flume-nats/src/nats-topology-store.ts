import { Bytes, DeliveryMode, SubscriptionStart, Topic } from "@joaofnds/flume";
import {
	BrokerResource,
	EntryAt,
	EntryReplacement,
	FlumeInstance,
	PositionResource,
	PresentPosition,
	PresentTopic,
	StoredEntry,
	Subscription,
	SubscriptionAddress,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume/adapter";

import { AnsweredRequests } from "./answered-requests";
import { BroadcastPositions } from "./broadcast-positions";
import { CompetingPositions } from "./competing-positions";
import { JetStreamSession } from "./jetstream-session";
import { RecordStream } from "./record-stream";
import { SharedStreams } from "./shared-streams";
import { TopicConsumers } from "./topic-consumers";
import { TopicStreams } from "./topic-streams";
import { topologyRead, topologyWrite } from "./topology-refusal";

interface Positions {
	inspect(subscription: Subscription): Promise<PositionResource>;
	create(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition>;
}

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
		const requests = new AnsweredRequests(() => session().connection, instance);
		const shared = new SharedStreams(session, requests, replicas);

		this.session = session;
		this.record = new RecordStream(session, requests, shared);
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

	createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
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
			this.positions(subscription).inspect(subscription),
		);
	}

	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		return topologyWrite(() =>
			this.positions(subscription).create(subscription, start),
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

	private positions({ delivery }: Subscription): Positions {
		return delivery === DeliveryMode.Broadcast
			? this.broadcast
			: this.competing;
	}

	private async reading<T>(read: () => Promise<T>): Promise<T> {
		return topologyRead(this.session().state, read);
	}
}
