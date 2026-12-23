import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import {
	SubscriptionEntry,
	SubscriptionSettings,
} from "../domain/subscription-entry";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry, TopicSettings } from "../domain/topic-entry";
import { EntrySettings, TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import { PositionResource, TopologyStore } from "../ports/topology-store";
import { DeclarationOutcome } from "./declaration-outcome";
import {
	DeclarationSettlement,
	endedWith,
	endingUnreadable,
	lostWith,
	RETIRED,
	WAITING,
} from "./declaration-settlement";
import { DeclarationTally } from "./declaration-tally";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import {
	NO_POSITION_READ,
	SubscriptionDeclarer,
} from "./subscription-declarer";
import { TopicDeclarer } from "./topic-declarer";
import { driftFrom } from "./topology-drift";
import { RecordedEntry, TopologyRecord } from "./topology-record";

type ReconcileStep =
	| DeclarationSettlement
	| { readonly kind: "create" }
	| {
			readonly kind: "replace";
			readonly current: RecordedEntry<TopologyEntry>;
			readonly next: TopologyEntry;
	  };

interface ReconcileTarget<S extends EntrySettings> {
	readonly ref: EntryRef<TopologyEntry<S>>;
	readonly own: TopologyEntry<S>;
	readonly inspect: () => Promise<PositionResource>;
	readonly create: () => Promise<DeclarationSettlement>;
	readonly changeInPlace: () => Promise<void>;
}

interface EntryPlan<S extends EntrySettings> {
	readonly target: ReconcileTarget<S>;
	readonly step: ReconcileStep;
}

/** Brings the topics and subscriptions the namespace owns to the settings it declares now, once every entry has a plan, so one that cannot change stops the rest before any does. */
export class Reconciler {
	private readonly record: TopologyRecord;
	private readonly topics: TopicDeclarer;
	private readonly subscriptions: SubscriptionDeclarer;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
		this.topics = new TopicDeclarer(store, this.record);
		this.subscriptions = new SubscriptionDeclarer(store, this.record);
	}

	async reconcile(declaration: Declaration): Promise<DeclarationOutcome> {
		const declaredAt = await this.store.serverTime();
		const topicPlans = new Map<TopicDeclaration, EntryPlan<TopicSettings>>();
		const subscriptionPlans = new Map<
			Subscription,
			EntryPlan<SubscriptionSettings>
		>();
		const tally = new DeclarationTally();

		for (const topic of declaration.topics)
			topicPlans.set(
				topic,
				await this.plan(this.topicTarget(topic, declaredAt)),
			);
		for (const subscription of declaration.subscriptions)
			subscriptionPlans.set(
				subscription,
				await this.plan(this.subscriptionTarget(subscription, declaredAt)),
			);

		for (const [{ topic }, plan] of topicPlans)
			tally.topic(topic, await this.carryOut(plan));
		for (const [subscription, plan] of subscriptionPlans) {
			const topicEnd = tally.topicEnd(subscription.topic);

			tally.subscription(
				subscription,
				topicEnd ? endedWith(topicEnd) : await this.carryOut(plan),
			);
		}

		return tally.outcome();
	}

	private topicTarget(
		topic: TopicDeclaration,
		declaredAt: number,
	): ReconcileTarget<TopicSettings> {
		return {
			ref: topicEntry(topic.topic),
			own: TopicEntry.of(topic, declaredAt),
			inspect: async () => {
				const resource = await this.store.inspectTopic(topic);
				if (resource.kind === "absent")
					return { kind: "absent", lost: ["messages"] };

				return resource;
			},
			create: () =>
				this.topics.declare(topic, declaredAt, { recreating: false }),
			changeInPlace: () => this.store.reconcileTopic(topic),
		};
	}

	private subscriptionTarget(
		subscription: Subscription,
		declaredAt: number,
	): ReconcileTarget<SubscriptionSettings> {
		return {
			ref: subscriptionEntry(subscription),
			own: SubscriptionEntry.of(subscription, declaredAt),
			inspect: async () =>
				subscription.delivery === DeliveryMode.Competing
					? this.store.inspectPosition(subscription)
					: NO_POSITION_READ,
			create: () => this.createSubscription(subscription, declaredAt),
			changeInPlace: () => this.store.reconcilePosition(subscription),
		};
	}

	private async createSubscription(
		subscription: Subscription,
		declaredAt: number,
	): Promise<DeclarationSettlement> {
		const topic = await this.record.entry(topicEntry(subscription.topic));
		if (topic === undefined) return WAITING;

		if (topic.state === "retired") return RETIRED;

		return this.subscriptions.declare(subscription, declaredAt, {
			recreating: false,
			startsInstance: false,
		});
	}

	private async plan<S extends EntrySettings>(
		target: ReconcileTarget<S>,
	): Promise<EntryPlan<S>> {
		return {
			target,
			step: await endingUnreadable(() => this.nextStep(target)),
		};
	}

	private async nextStep<S extends EntrySettings>({
		ref,
		own,
		inspect,
	}: ReconcileTarget<S>): Promise<ReconcileStep> {
		const current = await this.record.read(ref);
		if (current === undefined) return { kind: "create" };

		const recorded = current.entry;
		if (recorded.state === "retired") return RETIRED;

		const owned = recorded.owner === own.owner;
		const next = owned ? recorded.reconciledTo(own) : undefined;
		const resource = await inspect();
		if (resource.kind === "absent") return lostWith(resource.lost);

		if (next) return { kind: "replace", current, next };

		return {
			kind: "declared",
			drift: driftFrom(resource, { address: ref.address, recorded, own }),
		};
	}

	private carryOut<S extends EntrySettings>({
		target,
		step,
	}: EntryPlan<S>): Promise<DeclarationSettlement> {
		return endingUnreadable(() => this.settleFrom(step, target));
	}

	private async settleFrom<S extends EntrySettings>(
		first: ReconcileStep,
		target: ReconcileTarget<S>,
	): Promise<DeclarationSettlement> {
		let step = first;

		for (;;) {
			if (step.kind === "create") return target.create();

			if (step.kind !== "replace") return step;

			await target.changeInPlace();
			if (await this.record.replace(target.ref, step))
				return { kind: "declared", drift: [] };

			step = await this.nextStep(target);
		}
	}
}
