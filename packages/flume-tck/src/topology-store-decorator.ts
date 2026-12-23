import {
	BrokerResource,
	Bytes,
	EntryAt,
	EntryReplacement,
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

export class TopologyStoreDecorator implements TopologyStore {
	constructor(protected readonly inner: TopologyStore) {}

	get capsTopicBytes(): boolean {
		return this.inner.capsTopicBytes;
	}

	get capsTopicEntries(): boolean {
		return this.inner.capsTopicEntries;
	}

	topicLength(topic: Topic): Promise<number> {
		return this.inner.topicLength(topic);
	}

	serverTime(): Promise<number> {
		return this.inner.serverTime();
	}

	readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		return this.inner.readEntry(address);
	}

	createEntry(address: TopologyEntryAddress, entryAt: EntryAt): Promise<Bytes> {
		return this.inner.createEntry(address, entryAt);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		return this.inner.replaceEntry(address, { current, next });
	}

	inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		return this.inner.inspectTopic(declaration);
	}

	createTopic(declaration: TopicDeclaration): Promise<void> {
		return this.inner.createTopic(declaration);
	}

	reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		return this.inner.reconcileTopic(declaration);
	}

	reconcilePosition(subscription: Subscription): Promise<void> {
		return this.inner.reconcilePosition(subscription);
	}

	inspectPosition(subscription: Subscription): Promise<PositionResource> {
		return this.inner.inspectPosition(subscription);
	}

	createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		return this.inner.createPosition(subscription, start);
	}

	deletePosition(subscription: SubscriptionAddress): Promise<void> {
		return this.inner.deletePosition(subscription);
	}

	listSubscriptions(topic: Topic): Promise<readonly SubscriptionAddress[]> {
		return this.inner.listSubscriptions(topic);
	}

	deleteTopic(topic: Topic): Promise<void> {
		return this.inner.deleteTopic(topic);
	}
}
