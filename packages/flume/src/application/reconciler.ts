import { Subscription } from "../domain/subscription";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { Topic } from "../domain/topic";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry, TopicSettings } from "../domain/topic-entry";
import { TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import { TopologyStore } from "../ports/topology-store";
import { DeclarationReport } from "./declaration-outcome";
import { Declarer } from "./declarer";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { requireRetainingTopic } from "./retained-start";
import { EntryChange, TopologyRecord } from "./topology-record";

interface ReconcileTarget<E extends TopologyEntry> {
	readonly ref: EntryRef<E>;
	readonly owner: string;
	readonly reconciled: (recorded: E) => E;
	readonly changeInPlace: () => Promise<void>;
}

type ReconcileStep = () => Promise<void>;

export class Reconciler {
	private readonly record: TopologyRecord;

	constructor(
		private readonly store: TopologyStore,
		private readonly declarer: Declarer,
	) {
		this.record = new TopologyRecord(store);
	}

	async reconcile(declaration: Declaration): Promise<DeclarationReport> {
		const steps = await this.steps(declaration);

		for (const step of steps) await step();

		return this.declarer.declare(declaration);
	}

	private async steps({
		topics,
		subscriptions,
	}: Declaration): Promise<readonly ReconcileStep[]> {
		const steps: ReconcileStep[] = [];

		for (const topic of topics) {
			steps.push(await this.stepFor(this.topicTarget(topic)));
		}

		for (const subscription of subscriptions) {
			await this.requireCreatable(subscription, topics);
			steps.push(await this.stepFor(this.subscriptionTarget(subscription)));
		}

		return steps;
	}

	private topicTarget(
		declaration: TopicDeclaration,
	): ReconcileTarget<TopicEntry> {
		return {
			ref: topicEntry(declaration.topic),
			owner: declaration.owner,
			reconciled: (recorded) => recorded.reconciledTo(declaration),
			changeInPlace: () => this.store.reconcileTopic(declaration),
		};
	}

	private subscriptionTarget(
		subscription: Subscription,
	): ReconcileTarget<SubscriptionEntry> {
		return {
			ref: subscriptionEntry(subscription),
			owner: subscription.namespace,
			reconciled: (recorded) => recorded.reconciledTo(subscription),
			changeInPlace: () => this.store.reconcilePosition(subscription),
		};
	}

	private async requireCreatable(
		subscription: Subscription,
		topics: readonly TopicDeclaration[],
	): Promise<void> {
		if (subscription.from !== "retained") return;

		if (await this.record.holds(subscriptionEntry(subscription))) return;

		const topic = await this.maybeTopicSettings(subscription.topic, topics);
		if (topic !== undefined) requireRetainingTopic(subscription, topic);
	}

	private async maybeTopicSettings(
		topic: Topic,
		topics: readonly TopicDeclaration[],
	): Promise<TopicSettings | undefined> {
		const recorded = await this.record.maybeReadableEntry(topicEntry(topic));
		if (recorded !== undefined) return recorded.entry.settings;

		const declared = topics.find((candidate) => candidate.topic.equals(topic));

		return declared && TopicEntry.settingsOf(declared);
	}

	private async stepFor<E extends TopologyEntry>(
		target: ReconcileTarget<E>,
	): Promise<ReconcileStep> {
		const change = await this.maybeChange(target);
		return () => this.carryOut(target, change);
	}

	private async carryOut<E extends TopologyEntry>(
		target: ReconcileTarget<E>,
		first?: EntryChange,
	): Promise<void> {
		let change = first;
		while (change !== undefined) {
			await target.changeInPlace();

			if (await this.record.replace(target.ref, change)) return;

			change = await this.maybeChange(target);
		}
	}

	private async maybeChange<E extends TopologyEntry>({
		ref,
		owner,
		reconciled,
	}: ReconcileTarget<E>): Promise<EntryChange | undefined> {
		const current = await this.record.maybeReadableEntry(ref);
		if (
			current === undefined ||
			current.entry.state === "retired" ||
			current.entry.owner !== owner
		) {
			return undefined;
		}

		return { current, next: reconciled(current.entry) };
	}
}
