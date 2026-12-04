import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import {
	BrokerResource,
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { FakeServer } from "./fake-server";

export class FakeTopologyStore implements TopologyStore {
	constructor(
		private readonly server: FakeServer,
		private readonly clock: Clock,
		private readonly requireDeclarable: () => void,
	) {}

	async serverTime(): Promise<number> {
		this.requireDeclarable();
		return this.clock.now().getTime();
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		this.requireDeclarable();
		return this.server.readEntry(address);
	}

	async createEntry(
		address: TopologyEntryAddress,
		entry: Bytes,
	): Promise<void> {
		this.requireDeclarable();
		this.server.createEntry(address, entry);
	}

	async replaceEntry(
		address: TopologyEntryAddress,
		current: Bytes,
		next: Bytes,
	): Promise<boolean> {
		this.requireDeclarable();
		return this.server.replaceEntry(address, current, next);
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		this.requireDeclarable();
		return this.server.inspectTopic(declaration.topic);
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		this.requireDeclarable();
		this.server.createTopic(declaration.topic);
	}

	async inspectPosition(subscription: Subscription): Promise<BrokerResource> {
		this.requireDeclarable();
		return this.server.inspectPosition(subscription);
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		this.requireDeclarable();
		this.server.createPosition(subscription, start);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		this.requireDeclarable();
		this.server.deletePositionByFlume(subscription);
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		this.requireDeclarable();
		return this.server.listSubscriptions(topic);
	}

	async deleteTopic(topic: Topic): Promise<void> {
		this.requireDeclarable();
		this.server.deleteTopicByFlume(topic);
	}
}
