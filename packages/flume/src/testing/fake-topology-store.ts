import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Clock } from "../ports/clock";
import { Bytes } from "../ports/codec";
import {
	BrokerResource,
	EntryAt,
	EntryReplacement,
	PositionResource,
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { FakeServerState } from "./fake-server-state";

export interface TopologyGuards {
	readonly entryRead: (address: TopologyEntryAddress) => Promise<void>;
	readonly lengthRead: () => Promise<void>;
	readonly timeRead: () => Promise<void>;
	readonly everyOtherCall: () => Promise<void>;
}

export const UNGUARDED: TopologyGuards = {
	entryRead: async () => {},
	lengthRead: async () => {},
	timeRead: async () => {},
	everyOtherCall: async () => {},
};

export class FakeTopologyStore implements TopologyStore {
	constructor(
		private readonly server: FakeServerState,
		private readonly clock: Clock,
		private readonly guards: TopologyGuards,
	) {}

	get capsTopicBytes(): boolean {
		return this.server.capsTopicBytes;
	}

	get capsTopicEntries(): boolean {
		return this.server.capsTopicEntries;
	}

	async topicLength(topic: Topic): Promise<number> {
		await this.guards.lengthRead();
		return this.server.topicLength(topic);
	}

	async serverTime(): Promise<number> {
		await this.guards.timeRead();
		return this.server.nowMs(this.clock);
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		await this.guards.entryRead(address);
		return this.server.readEntry(address);
	}

	async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		await this.guards.everyOtherCall();
		return this.server.createEntry(
			address,
			entryAt(this.server.nowMs(this.clock)),
		);
	}

	async replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		await this.guards.everyOtherCall();
		return this.server.replaceEntry(address, { current, next });
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		await this.guards.everyOtherCall();
		return this.server.inspectTopic(declaration.topic);
	}

	async createTopic(declaration: TopicDeclaration): Promise<void> {
		await this.guards.everyOtherCall();
		this.server.createTopic(declaration.topic, declaration.retention);
	}

	async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		await this.guards.everyOtherCall();
		this.server.reconcileTopic(declaration.topic, declaration.retention);
	}

	async reconcilePosition(subscription: Subscription): Promise<void> {
		await this.guards.everyOtherCall();
		this.server.reconcilePosition(subscription);
	}

	async inspectPosition(subscription: Subscription): Promise<PositionResource> {
		await this.guards.everyOtherCall();
		return this.server.inspectPosition(subscription);
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<void> {
		await this.guards.everyOtherCall();
		this.server.createPosition(subscription, start);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		await this.guards.everyOtherCall();
		this.server.deletePositionByFlume(subscription);
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		await this.guards.everyOtherCall();
		return this.server.listSubscriptions(topic);
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await this.guards.everyOtherCall();
		this.server.deleteTopicByFlume(topic);
	}
}
