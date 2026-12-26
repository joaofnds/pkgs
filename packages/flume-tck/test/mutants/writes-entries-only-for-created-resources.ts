import { Bytes, SubscriptionStart } from "@joaofnds/flume";
import {
	EntryAt,
	PresentPosition,
	PresentTopic,
	Subscription,
	TopicDeclaration,
	TopologyEntryAddress,
} from "@joaofnds/flume/adapter";

import { TopologyStoreDecorator } from "../../src/topology-store-decorator";

export class WritesEntriesOnlyForCreatedResources extends TopologyStoreDecorator {
	private readonly created = new Set<string>();

	override async createTopic(
		declaration: TopicDeclaration,
	): Promise<PresentTopic> {
		this.created.add(declaration.topic.name);
		return this.inner.createTopic(declaration);
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		this.created.add(subscription.key());
		return this.inner.createPosition(subscription, start);
	}

	override async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		const key =
			address.kind === "topic"
				? address.topic.name
				: address.subscription.key();
		if (this.created.has(key)) return this.inner.createEntry(address, entryAt);

		return entryAt(await this.inner.serverTime());
	}
}
