import { Subscription } from "../domain/subscription";
import { TopicDeclaration } from "../domain/topic-declaration";
import { Declaration } from "../ports/declaration";
import { TopologyStore } from "../ports/topology-store";
import { DeclarationMode } from "./declaration-mode";
import { DeclarationOutcome } from "./declaration-outcome";
import {
	DeclarationSettlement,
	endedWith,
	endingUnreadable,
	NOT_DECLARED,
	RETIRED,
	WAITING,
} from "./declaration-settlement";
import { DeclarationTally } from "./declaration-tally";
import { topicEntry } from "./entry-ref";
import { Recreation } from "./recreation";
import { SubscriptionDeclarer } from "./subscription-declarer";
import { TopicDeclarer } from "./topic-declarer";
import { TopologyRecord } from "./topology-record";

const NO_RECREATION: Recreation = Object.freeze({
	topics: [],
	subscriptions: [],
});

interface Declaring {
	readonly mode: DeclarationMode;
	readonly recreate: Recreation;
	readonly startsInstance: boolean;
}

interface Settling extends Declaring {
	readonly declaredAt: number;
	readonly declaredTopics: ReadonlySet<string>;
}

export class Declarer {
	private readonly record: TopologyRecord;
	private readonly topics: TopicDeclarer;
	private readonly subscriptions: SubscriptionDeclarer;

	constructor(private readonly store: TopologyStore) {
		this.record = new TopologyRecord(store);
		this.topics = new TopicDeclarer(store, this.record);
		this.subscriptions = new SubscriptionDeclarer(store, this.record);
	}

	/** Declares for a deploy step, which reads no subscription: writes the entries and creates the shared resources, and no broadcast position. */
	declare(
		declaration: Declaration,
		{ recreate = NO_RECREATION }: { readonly recreate?: Recreation } = {},
	): Promise<DeclarationOutcome> {
		return this.settle(declaration, {
			mode: "create",
			recreate,
			startsInstance: false,
		});
	}

	/** Declares for a start: as `declare`, and also creates this instance's broadcast positions, which it goes on to read. */
	declareToStart(declaration: Declaration): Promise<DeclarationOutcome> {
		return this.settle(declaration, {
			mode: "create",
			recreate: NO_RECREATION,
			startsInstance: true,
		});
	}

	verify(declaration: Declaration): Promise<DeclarationOutcome> {
		return this.settle(declaration, {
			mode: "verify",
			recreate: NO_RECREATION,
			startsInstance: true,
		});
	}

	private async settle(
		declaration: Declaration,
		declaring: Declaring,
	): Promise<DeclarationOutcome> {
		const settling: Settling = {
			...declaring,
			declaredAt: await this.store.serverTime(),
			declaredTopics: new Set(
				declaration.topics.map(({ topic }) => topic.key()),
			),
		};
		const tally = new DeclarationTally();

		for (const topic of declaring.recreate.topics)
			await this.topics.requireRecreatable(topic, settling.declaredAt);

		for (const declared of declaration.topics)
			tally.topic(
				declared.topic,
				await endingUnreadable(() => this.settleTopic(declared, settling)),
			);

		for (const subscription of declaration.subscriptions) {
			const topicEnd = tally.topicEnd(subscription.topic);
			const settlement = topicEnd
				? endedWith(topicEnd)
				: await endingUnreadable(() =>
						this.settleSubscription(subscription, settling),
					);

			tally.subscription(subscription, settlement);
		}

		return tally.outcome();
	}

	private settleTopic(
		declaration: TopicDeclaration,
		{ mode, recreate, declaredAt }: Settling,
	): Promise<DeclarationSettlement> {
		if (mode === "verify") return this.topics.verify(declaration, declaredAt);

		return this.topics.declare(declaration, declaredAt, {
			recreating: recreate.topics.includes(declaration),
		});
	}

	private async settleSubscription(
		subscription: Subscription,
		settling: Settling,
	): Promise<DeclarationSettlement> {
		const { topic } = subscription;
		if (settling.declaredTopics.has(topic.key()))
			return this.settlePosition(subscription, settling);

		const recorded = await this.record.entry(topicEntry(topic));
		if (recorded === undefined)
			return settling.mode === "verify" ? NOT_DECLARED : WAITING;

		if (recorded.state === "retired") return RETIRED;

		const settlement = await this.settlePosition(subscription, settling);
		if (settlement.kind !== "declared") return settlement;

		return { ...settlement, topicRetention: recorded.settings };
	}

	private settlePosition(
		subscription: Subscription,
		{ mode, recreate, startsInstance, declaredAt }: Settling,
	): Promise<DeclarationSettlement> {
		if (mode === "verify")
			return this.subscriptions.verify(subscription, declaredAt);

		return this.subscriptions.declare(subscription, declaredAt, {
			recreating: recreate.subscriptions.includes(subscription),
			startsInstance,
		});
	}
}
