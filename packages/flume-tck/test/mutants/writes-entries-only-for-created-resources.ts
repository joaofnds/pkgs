import {
	Bytes,
	Subscription,
	SubscriptionStart,
	TopicDeclaration,
	TopologyEntryAddress,
	TopologyStore,
} from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

class CreatorOnlyStore extends TopologyStoreDecorator {
	private readonly created = new Set<string>();

	override async createTopic(declaration: TopicDeclaration): Promise<void> {
		this.created.add(declaration.topic.key());
		await this.inner.createTopic(declaration);
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		this.created.add(subscription.key());
		await this.inner.createPosition(subscription, start);
	}

	override async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		const key =
			address.kind === "topic"
				? address.topic.key()
				: address.subscription.key();
		if (this.created.has(key)) await this.inner.createEntry(address, entry);
	}
}

export class WritesEntriesOnlyForCreatedResources extends BrokerDecorator {
	private readonly store = new CreatorOnlyStore(this.inner.topology);

	override get topology(): TopologyStore {
		return this.store;
	}
}
