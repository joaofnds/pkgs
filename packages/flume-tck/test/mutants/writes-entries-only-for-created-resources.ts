import {
	Bytes,
	EntryAt,
	Subscription,
	SubscriptionStart,
	TopicDeclaration,
	TopologyEntryAddress,
} from "@joaofnds/flume";
import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class WritesEntriesOnlyForCreatedResources extends TopologyStoreDecorator {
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
		entryAt: EntryAt,
	): Promise<Bytes> {
		const key =
			address.kind === "topic"
				? address.topic.key()
				: address.subscription.key();
		if (this.created.has(key)) return this.inner.createEntry(address, entryAt);

		return entryAt(await this.inner.serverTime());
	}
}
