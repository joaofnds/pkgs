import {
	BrokerResource,
	Bytes,
	StoredEntry,
	Subscription,
	SubscriptionAddress,
	Topic,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";

export class TopologyStoreDecorator implements TopologyStore {
	constructor(protected readonly inner: TopologyStore) {}

	serverTime(): Promise<number> {
		return this.inner.serverTime();
	}

	readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		return this.inner.readEntry(address);
	}

	createEntry(address: TopologyEntryAddress, entry: Bytes): Promise<void> {
		return this.inner.createEntry(address, entry);
	}

	replaceEntry(
		address: TopologyEntryAddress,
		current: Bytes,
		next: Bytes,
	): Promise<boolean> {
		return this.inner.replaceEntry(address, current, next);
	}

	inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		return this.inner.inspectTopic(declaration);
	}

	createTopic(declaration: TopicDeclaration): Promise<void> {
		return this.inner.createTopic(declaration);
	}

	inspectPosition(subscription: Subscription): Promise<BrokerResource> {
		return this.inner.inspectPosition(subscription);
	}

	createPosition(subscription: Subscription): Promise<void> {
		return this.inner.createPosition(subscription);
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
