import { Subscription } from "../domain/subscription";
import { SubscriptionAddress } from "../domain/subscription-address";
import { SubscriptionStart } from "../domain/subscription-start";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Bytes } from "../ports/codec";
import { FlumeInstance } from "../ports/flume-instance";
import {
	BrokerResource,
	EntryAt,
	EntryReplacement,
	PositionResource,
	PresentPosition,
	PresentTopic,
	StoredEntry,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { FakeServerState } from "./fake-server-state";

export interface TopologyGuards {
	readonly entryRead: (address: TopologyEntryAddress) => Promise<void>;
	readonly lengthRead: () => Promise<void>;
	readonly timeRead: () => Promise<void>;
	readonly read: () => Promise<void>;
	readonly write: () => Promise<void>;
}

export const UNGUARDED: TopologyGuards = {
	entryRead: async () => {},
	lengthRead: async () => {},
	timeRead: async () => {},
	read: async () => {},
	write: async () => {},
};

export class FakeTopologyStore implements TopologyStore {
	constructor(
		private readonly server: FakeServerState,
		private readonly instance: Pick<FlumeInstance, "id" | "clock">,
		private readonly guards: TopologyGuards = UNGUARDED,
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

		return this.nowMs();
	}

	async readEntry(address: TopologyEntryAddress): Promise<StoredEntry> {
		await this.guards.entryRead(address);

		return this.server.readEntry(address);
	}

	async createEntry(
		address: TopologyEntryAddress,
		entryAt: EntryAt,
	): Promise<Bytes> {
		await this.guards.write();

		return this.server.createEntry(address, entryAt(this.nowMs()));
	}

	async replaceEntry(
		address: TopologyEntryAddress,
		{ current, next }: EntryReplacement,
	): Promise<boolean> {
		await this.guards.write();

		return this.server.replaceEntry(address, { current, next });
	}

	async inspectTopic(declaration: TopicDeclaration): Promise<BrokerResource> {
		await this.guards.read();

		return this.server.inspectTopic(declaration.topic);
	}

	async createTopic(declaration: TopicDeclaration): Promise<PresentTopic> {
		await this.guards.write();

		return this.server.createTopic(declaration.topic, declaration.retention);
	}

	async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		await this.guards.write();

		this.server.reconcileTopic(declaration.topic, declaration.retention);
	}

	async reconcilePosition(subscription: Subscription): Promise<void> {
		await this.guards.write();

		this.server.reconcilePosition(subscription, this.instance.id);
	}

	async inspectPosition(subscription: Subscription): Promise<PositionResource> {
		await this.guards.read();

		return this.server.inspectPosition(subscription, this.instance.id);
	}

	async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		await this.guards.write();

		return this.server.createPosition(subscription, start, this.instance.id);
	}

	async deletePosition(subscription: SubscriptionAddress): Promise<void> {
		await this.guards.write();

		this.server.deletePositionByFlume(subscription);
	}

	async listSubscriptions(
		topic: Topic,
	): Promise<readonly SubscriptionAddress[]> {
		await this.guards.read();

		return this.server.listSubscriptions(topic);
	}

	async deleteTopic(topic: Topic): Promise<void> {
		await this.guards.write();

		this.server.deleteTopicByFlume(topic);
	}

	private nowMs(): number {
		return this.server.adoptClock(this.instance.clock).now().getTime();
	}
}
