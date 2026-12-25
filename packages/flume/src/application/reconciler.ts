import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { TopicDeclaration } from "../domain/topic-declaration";
import { TopicEntry } from "../domain/topic-entry";
import { TopologyEntry } from "../domain/topology-entry";
import { Declaration } from "../ports/declaration";
import { PositionResource, TopologyStore } from "../ports/topology-store";
import { DeclarationReport } from "./declaration-outcome";
import { DeclarationRules } from "./declaration-rules";
import { DeclarationTally } from "./declaration-tally";
import { Declarer } from "./declarer";
import {
	DeclaredEntry,
	EndedEntry,
	endedWithout,
	endingUnreadable,
	RETIRED,
	SubscriptionOutcome,
	TopicOutcome,
} from "./entry-outcome";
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

interface ReconcileTarget<E extends TopologyEntry, Created> {
	readonly ref: EntryRef<E>;
	readonly owner: string;
	readonly own: E["settings"];
	readonly reconciled: (recorded: E) => E;
	readonly inspect: () => Promise<PositionResource>;
	readonly create: () => Promise<Created>;
	readonly changeInPlace: () => Promise<void>;
}

interface EntryPlan<E extends TopologyEntry, Created> {
	readonly target: ReconcileTarget<E, Created>;
	readonly step: ReconcileStep;
}

type TopicPlan = EntryPlan<TopicEntry, TopicOutcome>;

type SubscriptionPlan = EntryPlan<SubscriptionEntry, SubscriptionOutcome>;

interface DeclarationPlan {
	readonly topics: ReadonlyMap<TopicDeclaration, TopicPlan>;
	readonly subscriptions: ReadonlyMap<Subscription, SubscriptionPlan>;
}

export class Reconciler {
	private readonly record: TopologyRecord;
	private readonly rules: DeclarationRules;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
		this.rules = new Declarer(store).rulesToDeclare();
	}

	async reconcile(declaration: Declaration): Promise<DeclarationReport> {
		return this.carryOut(await this.plans(declaration));
	}

	private async plans(declaration: Declaration): Promise<DeclarationPlan> {
		const topics = new Map<TopicDeclaration, TopicPlan>();
		const subscriptions = new Map<Subscription, SubscriptionPlan>();

		for (const topic of declaration.topics) {
			topics.set(topic, await this.plan(this.topicTarget(topic)));
		}

		for (const subscription of declaration.subscriptions) {
			const plan = await this.plan(this.subscriptionTarget(subscription));
			if (plan.step.kind === "create") {
				await this.requireCreatable(subscription, declaration);
			}

			subscriptions.set(subscription, plan);
		}

		return { topics, subscriptions };
	}

	private async carryOut({
		topics,
		subscriptions,
	}: DeclarationPlan): Promise<DeclarationReport> {
		const endedTopics = new Map<string, EndedEntry>();
		const tally = new DeclarationTally();

		for (const [entry, plan] of topics) {
			const outcome = await this.execute(plan);

			if (outcome.kind === "ended") {
				endedTopics.set(entry.topic.name, outcome);
			}

			tally.topic(entry.topic, outcome);
		}

		for (const [subscription, plan] of subscriptions) {
			const endedTopic = endedTopics.get(subscription.topic.name);
			if (endedTopic === undefined) {
				const outcome = await this.execute(plan);
				tally.subscription(subscription, outcome);
			} else {
				tally.subscription(subscription, endedTopic);
			}
		}

		return tally.report();
	}

	private topicTarget(
		declaration: TopicDeclaration,
	): ReconcileTarget<TopicEntry, TopicOutcome> {
		return {
			ref: topicEntry(declaration.topic),
			owner: declaration.owner,
			own: TopicEntry.settingsOf(declaration),
			reconciled: (recorded) => recorded.reconciledTo(declaration),
			inspect: async () => {
				const resource = await this.store.inspectTopic(declaration);
				if (resource.kind === "absent") {
					return { kind: "absent", lost: ["messages"] };
				}

				return resource;
			},
			create: () => this.rules.applyToTopic(declaration),
			changeInPlace: () => this.store.reconcileTopic(declaration),
		};
	}

	private subscriptionTarget(
		subscription: Subscription,
	): ReconcileTarget<SubscriptionEntry, SubscriptionOutcome> {
		return {
			ref: subscriptionEntry(subscription),
			owner: subscription.namespace,
			own: SubscriptionEntry.settingsOf(subscription),
			reconciled: (recorded) => recorded.reconciledTo(subscription),
			inspect: async () =>
				subscription.delivery === DeliveryMode.Competing
					? this.store.inspectPosition(subscription)
					: UNREAD_POSITION,
			create: () => this.rules.applyToSubscription(subscription),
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
		if (declared !== undefined) {
			requireRetainingTopic(subscription, TopicEntry.settingsOf(declared));
			return;
		}

		const recorded = await this.record.maybeReadableEntry(
			topicEntry(subscription.topic),
		);
		if (recorded !== undefined) {
			requireRetainingTopic(subscription, recorded.settings);
		}
	}

	private async plan<E extends TopologyEntry, Created>(
		target: ReconcileTarget<E, Created>,
	): Promise<EntryPlan<E, Created>> {
		return {
			target,
			step: await endingUnreadable(() => this.nextStep(target)),
		};
	}

	private async nextStep<E extends TopologyEntry, Created>({
		ref,
		owner,
		own,
		reconciled,
		inspect,
	}: ReconcileTarget<E, Created>): Promise<ReconcileStep> {
		const current = await this.record.maybeRecordedEntry(ref);
		if (current === undefined) return { kind: "create" };

		const recorded = current.entry;
		if (recorded.state === "retired") return RETIRED;

		const next = recorded.owner === owner ? reconciled(recorded) : undefined;
		const resource = await inspect();
		if (resource.kind === "absent") return endedWithout(resource.lost);

		if (next) return { kind: "replace", current, next };

		return {
			kind: "declared",
			drift: driftFrom(resource, { address: ref.address, recorded, own }),
		};
	}

	private execute<E extends TopologyEntry, Created>({
		target,
		step,
	}: EntryPlan<E, Created>): Promise<Created | DeclaredEntry | EndedEntry> {
		return endingUnreadable(() => this.executeFrom(step, target));
	}

	private async executeFrom<E extends TopologyEntry, Created>(
		first: ReconcileStep,
		target: ReconcileTarget<E, Created>,
	): Promise<Created | DeclaredEntry | EndedEntry> {
		let step = first;
		for (;;) {
			if (step.kind === "create") return target.create();

			if (step.kind !== "replace") return step;

			await target.changeInPlace();

			if (await this.record.replace(target.ref, step)) {
				return { kind: "declared", drift: [] };
			}

			step = await this.nextStep(target);
		}
	}
}
