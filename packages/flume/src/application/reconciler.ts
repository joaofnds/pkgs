import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import {
	PositionResource,
	TopologyEntryAddress,
	TopologyStore,
} from "../ports/topology-store";
import { DeclarationOutcome, DeclarationTally } from "./declaration-outcome";
import {
	DeclarationSettlement,
	endedWith,
	endingUnreadable,
	lostWith,
	RETIRED,
	WAITING,
} from "./declaration-settlement";
import { sourceOf } from "./entry-source";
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
			readonly current: RecordedEntry;
			readonly next: TopologyEntry;
	  };

interface ReconcileTarget {
	readonly address: TopologyEntryAddress;
	readonly own: TopologyEntry;
	readonly inspect: () => Promise<PositionResource>;
	readonly create: () => Promise<DeclarationSettlement>;
	readonly changeInPlace: () => Promise<void>;
}

interface EntryPlan {
	readonly target: ReconcileTarget;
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
		const topicPlans = new Map<TopicDeclaration, EntryPlan>();
		const subscriptionPlans = new Map<Subscription, EntryPlan>();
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
	): ReconcileTarget {
		return {
			address: { kind: "topic", topic: topic.topic },
			own: TopologyEntry.forTopic(topic, declaredAt),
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
	): ReconcileTarget {
		return {
			address: { kind: "subscription", subscription },
			own: TopologyEntry.forSubscription(subscription, declaredAt),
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
		const topic = await this.record.topic(subscription.topic);
		if (topic === undefined) return WAITING;

		if (topic.state === "retired") return RETIRED;

		return this.subscriptions.declare(subscription, declaredAt, {
			recreating: false,
			startsInstance: false,
		});
	}

	private async plan(target: ReconcileTarget): Promise<EntryPlan> {
		return {
			target,
			step: await endingUnreadable(() => this.nextStep(target)),
		};
	}

	private async nextStep({
		address,
		own,
		inspect,
	}: ReconcileTarget): Promise<ReconcileStep> {
		const current = await this.record.read(address);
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
			drift: driftFrom(
				resource,
				recorded.differencesFrom(own),
				sourceOf(address),
			),
		};
	}

	private carryOut({
		target,
		step,
	}: EntryPlan): Promise<DeclarationSettlement> {
		return endingUnreadable(() => this.settleFrom(step, target));
	}

	private async settleFrom(
		first: ReconcileStep,
		target: ReconcileTarget,
	): Promise<DeclarationSettlement> {
		let step = first;

		for (;;) {
			if (step.kind === "create") return target.create();

			if (step.kind !== "replace") return step;

			await target.changeInPlace();
			if (await this.record.replace(target.address, step.current, step.next))
				return { kind: "declared", drift: [] };

			step = await this.nextStep(target);
		}
	}
}
