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
import { DeclarationReport } from "./declaration-outcome";
import {
	DeclaredEntry,
	EndedEntry,
	endedWithout,
	endingUnreadable,
	RETIRED,
	SubscriptionSettlement,
	TopicSettlement,
} from "./declaration-settlement";
import { DeclarationSettler } from "./declaration-settler";
import { DeclarationTally } from "./declaration-tally";
import { Declarer } from "./declarer";
import { EntryRef, subscriptionEntry, topicEntry } from "./entry-ref";
import { UNREAD_POSITION } from "./position-source";
import { requireRetainingTopic } from "./retained-start";
import { driftFrom } from "./topology-drift";
import { RecordedEntry, TopologyRecord } from "./topology-record";

type ReconcileStep =
	| DeclaredEntry
	| EndedEntry
	| { readonly kind: "create" }
	| {
			readonly kind: "replace";
			readonly current: RecordedEntry<TopologyEntry>;
			readonly next: TopologyEntry;
	  };

interface ReconcileTarget<S extends EntrySettings, Created> {
	readonly ref: EntryRef<TopologyEntry<S>>;
	readonly owner: string;
	readonly own: S;
	readonly inspect: () => Promise<PositionResource>;
	readonly create: () => Promise<Created>;
	readonly changeInPlace: () => Promise<void>;
}

interface EntryPlan<S extends EntrySettings, Created> {
	readonly target: ReconcileTarget<S, Created>;
	readonly step: ReconcileStep;
}

/** Every entry has a plan before any changes, so one that cannot change stops the rest. */
export class Reconciler {
	private readonly record: TopologyRecord;
	private readonly settler: DeclarationSettler;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
		this.settler = new Declarer(store).settlerToDeclare();
	}

	async reconcile(declaration: Declaration): Promise<DeclarationReport> {
		const topicPlans = new Map<
			TopicDeclaration,
			EntryPlan<TopicSettings, TopicSettlement>
		>();
		const subscriptionPlans = new Map<
			Subscription,
			EntryPlan<SubscriptionSettings, SubscriptionSettlement>
		>();
		const endedTopics = new Map<string, EndedEntry>();
		const tally = new DeclarationTally();

		for (const topic of declaration.topics)
			topicPlans.set(topic, await this.plan(this.topicTarget(topic)));

		for (const subscription of declaration.subscriptions) {
			const plan = await this.plan(this.subscriptionTarget(subscription));
			if (plan.step.kind === "create")
				await this.requireCreatable(subscription, declaration);

			subscriptionPlans.set(subscription, plan);
		}

		for (const [{ topic }, plan] of topicPlans) {
			const settlement = await this.carryOut(plan);

			if (settlement.kind === "ended") endedTopics.set(topic.key(), settlement);
			tally.topic(topic, settlement);
		}

		for (const [subscription, plan] of subscriptionPlans)
			tally.subscription(
				subscription,
				endedTopics.get(subscription.topic.key()) ??
					(await this.carryOut(plan)),
			);

		return tally.report();
	}

	private topicTarget(
		declaration: TopicDeclaration,
	): ReconcileTarget<TopicSettings, TopicSettlement> {
		return {
			ref: topicEntry(declaration.topic),
			owner: declaration.owner,
			own: TopicEntry.settingsOf(declaration),
			inspect: async () => {
				const resource = await this.store.inspectTopic(declaration);
				if (resource.kind === "absent")
					return { kind: "absent", lost: ["messages"] };

				return resource;
			},
			create: () => this.settler.settleTopic(declaration),
			changeInPlace: () => this.store.reconcileTopic(declaration),
		};
	}

	private subscriptionTarget(
		subscription: Subscription,
	): ReconcileTarget<SubscriptionSettings, SubscriptionSettlement> {
		return {
			ref: subscriptionEntry(subscription),
			owner: subscription.namespace,
			own: SubscriptionEntry.settingsOf(subscription),
			inspect: async () =>
				subscription.delivery === DeliveryMode.Competing
					? this.store.inspectPosition(subscription)
					: UNREAD_POSITION,
			create: () => this.settler.settleSubscription(subscription),
			changeInPlace: () => this.store.reconcilePosition(subscription),
		};
	}

	private async requireCreatable(
		subscription: Subscription,
		{ topics }: Declaration,
	): Promise<void> {
		if (subscription.from !== "retained") return;

		const declared = topics.find(({ topic }) =>
			topic.equals(subscription.topic),
		);
		const settings = declared
			? TopicEntry.settingsOf(declared)
			: (await this.record.readable(topicEntry(subscription.topic)))?.settings;

		if (settings !== undefined) requireRetainingTopic(settings);
	}

	private async plan<S extends EntrySettings, Created>(
		target: ReconcileTarget<S, Created>,
	): Promise<EntryPlan<S, Created>> {
		return {
			target,
			step: await endingUnreadable(() => this.nextStep(target)),
		};
	}

	private async nextStep<S extends EntrySettings, Created>({
		ref,
		owner,
		own,
		inspect,
	}: ReconcileTarget<S, Created>): Promise<ReconcileStep> {
		const current = await this.record.read(ref);
		if (current === undefined) return { kind: "create" };

		const recorded = current.entry;
		if (recorded.state === "retired") return RETIRED;

		const next =
			recorded.owner === owner ? recorded.reconciledTo(own) : undefined;
		const resource = await inspect();
		if (resource.kind === "absent") return endedWithout(resource.lost);

		if (next) return { kind: "replace", current, next };

		return {
			kind: "declared",
			drift: driftFrom(resource, { address: ref.address, recorded, own }),
		};
	}

	private carryOut<S extends EntrySettings, Created>({
		target,
		step,
	}: EntryPlan<S, Created>): Promise<Created | DeclaredEntry | EndedEntry> {
		return endingUnreadable(() => this.settleFrom(step, target));
	}

	private async settleFrom<S extends EntrySettings, Created>(
		first: ReconcileStep,
		target: ReconcileTarget<S, Created>,
	): Promise<Created | DeclaredEntry | EndedEntry> {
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
