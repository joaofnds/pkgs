import { Subscription } from "../domain/subscription";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopicDeclaration } from "../domain/topic-declaration";
import {
	PresentPosition,
	StoredEntry,
	TopologyEntryAddress,
} from "../ports/topology-store";
import { FakeTopologyStore } from "../testing/fake-topology-store";

export class InterruptedTopologyStore extends FakeTopologyStore {
	private beforeTopicChange = () => {};
	private beforePositionCreate = () => {};
	private afterFirstEntryRead = () => {};

	interruptTopicChange(interruption: () => void): void {
		this.beforeTopicChange = interruption;
	}

	interruptPositionCreate(interruption: () => void): void {
		this.beforePositionCreate = interruption;
	}

	interruptAfterFirstEntryRead(interruption: () => void): void {
		this.afterFirstEntryRead = interruption;
	}

	override async readEntry(
		address: TopologyEntryAddress,
	): Promise<StoredEntry> {
		const stored = await super.readEntry(address);
		const interruption = this.afterFirstEntryRead;

		this.afterFirstEntryRead = () => {};
		interruption();

		return stored;
	}

	override async reconcileTopic(declaration: TopicDeclaration): Promise<void> {
		this.beforeTopicChange();
		await super.reconcileTopic(declaration);
	}

	override async createPosition(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PresentPosition> {
		this.beforePositionCreate();
		return super.createPosition(subscription, start);
	}
}
