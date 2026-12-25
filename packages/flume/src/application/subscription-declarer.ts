import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopicSettings } from "../domain/topic-entry";
import { PresentPosition } from "../ports/topology-store";
import {
	DeclaredPosition,
	NOT_DECLARED,
	PositionOutcome,
	RETIRED,
} from "./entry-outcome";
import { subscriptionEntry } from "./entry-ref";
import { PositionSource } from "./position-source";
import { recordedTerms } from "./recorded-terms";
import { requireRetainingTopic } from "./retained-start";
import { driftFrom } from "./topology-drift";
import { TopologyRecord } from "./topology-record";

/** A `new` start would skip what an owner that declares meanwhile has sent. */
const AHEAD_OF_OWNER: SubscriptionStart = "retained";

export class SubscriptionDeclarer {
	constructor(
		private readonly record: TopologyRecord,
		private readonly positions: Readonly<Record<DeliveryMode, PositionSource>>,
	) {}

	async declare(
		subscription: Subscription,
		topic: TopicSettings,
	): Promise<PositionOutcome> {
		const recorded = await this.record.maybeEntry(
			subscriptionEntry(subscription),
		);
		if (recorded === undefined) return this.first(subscription, topic);

		return this.verified(subscription, recorded);
	}

	async declareAhead(subscription: Subscription): Promise<PositionOutcome> {
		const recorded = await this.record.maybeEntry(
			subscriptionEntry(subscription),
		);
		if (recorded === undefined) {
			return this.foundOrCreated(subscription, AHEAD_OF_OWNER);
		}

		return this.verified(subscription, recorded);
	}

	async verify(subscription: Subscription): Promise<PositionOutcome> {
		const recorded = await this.record.maybeEntry(
			subscriptionEntry(subscription),
		);
		if (recorded === undefined) return NOT_DECLARED;

		return this.verified(subscription, recorded);
	}

	async recreate(
		subscription: Subscription,
		topic: TopicSettings,
	): Promise<PositionOutcome> {
		const recorded = await this.record.maybeEntry(
			subscriptionEntry(subscription),
		);
		if (recorded === undefined) return this.first(subscription, topic);

		return this.recreated(subscription, "new");
	}

	recreateAhead(subscription: Subscription): Promise<PositionOutcome> {
		return this.recreated(subscription, AHEAD_OF_OWNER);
	}

	private async verified(
		subscription: Subscription,
		recorded: SubscriptionEntry,
	): Promise<PositionOutcome> {
		if (recorded.state === "retired") return RETIRED;

		const position =
			await this.positions[subscription.delivery].provideForRecorded(
				subscription,
			);
		if (position.kind !== "present") return position;

		return declaredPosition(subscription, position, recorded);
	}

	private async recreated(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionOutcome> {
		const reactivated = await this.record.reactivate(
			subscriptionEntry(subscription),
			(declaredAt) => SubscriptionEntry.of(subscription, declaredAt),
		);
		if (!reactivated) return RETIRED;

		return this.foundOrCreated(subscription, start);
	}

	private async first(
		subscription: Subscription,
		topic: TopicSettings,
	): Promise<PositionOutcome> {
		if (subscription.from === "retained") {
			requireRetainingTopic(subscription, topic);
		}

		return this.foundOrCreated(subscription, subscription.from);
	}

	private async foundOrCreated(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionOutcome> {
		const position = await this.positions[subscription.delivery].provideForNew(
			subscription,
			start,
		);
		if (position.kind !== "present") return position;

		const recorded = await this.record.writeIfAbsent(
			subscriptionEntry(subscription),
			(declaredAt) => SubscriptionEntry.of(subscription, declaredAt),
		);

		return declaredPosition(subscription, position, recorded);
	}
}

function declaredPosition(
	subscription: Subscription,
	position: PresentPosition,
	recorded: SubscriptionEntry,
): DeclaredPosition {
	return {
		kind: "declared",
		drift: driftFrom(position, {
			address: subscriptionEntry(subscription).address,
			recorded,
			declared: SubscriptionEntry.declaredBy(subscription),
		}),
		terms: recordedTerms(position, recorded),
	};
}
