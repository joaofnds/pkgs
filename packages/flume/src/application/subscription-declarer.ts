import { DeliveryMode } from "../domain/delivery-mode";
import { Subscription } from "../domain/subscription";
import { SubscriptionEntry } from "../domain/subscription-entry";
import { SubscriptionStart } from "../domain/subscription-start";
import { TopicSettings } from "../domain/topic-entry";
import { PresentPosition } from "../ports/topology-store";
import {
	DeclaredPosition,
	NOT_DECLARED,
	PositionSettlement,
	RETIRED,
} from "./declaration-settlement";
import { subscriptionEntry } from "./entry-ref";
import { PositionSource } from "./position-source";
import { recordedTerms } from "./recorded-terms";
import { requireRetainingTopic } from "./retained-start";
import { driftFrom } from "./topology-drift";
import { TopologyRecord } from "./topology-record";

export class SubscriptionDeclarer {
	constructor(
		private readonly record: TopologyRecord,
		private readonly positions: Readonly<Record<DeliveryMode, PositionSource>>,
	) {}

	async declare(
		subscription: Subscription,
		topic: TopicSettings,
	): Promise<PositionSettlement> {
		const recorded = await this.record.entry(subscriptionEntry(subscription));
		if (recorded === undefined) return this.first(subscription, topic);

		return this.verified(subscription, recorded);
	}

	async verify(subscription: Subscription): Promise<PositionSettlement> {
		const recorded = await this.record.entry(subscriptionEntry(subscription));
		if (recorded === undefined) return NOT_DECLARED;

		return this.verified(subscription, recorded);
	}

	async recreate(
		subscription: Subscription,
		topic: TopicSettings,
	): Promise<PositionSettlement> {
		const ref = subscriptionEntry(subscription);
		if ((await this.record.entry(ref)) === undefined)
			return this.first(subscription, topic);

		const reactivated = await this.record.reactivate(ref, (declaredAt) =>
			SubscriptionEntry.of(subscription, declaredAt),
		);
		if (!reactivated) return RETIRED;

		return this.foundOrCreated(subscription, "new");
	}

	private async verified(
		subscription: Subscription,
		recorded: SubscriptionEntry,
	): Promise<PositionSettlement> {
		if (recorded.state === "retired") return RETIRED;

		const position =
			await this.positions[subscription.delivery].recorded(subscription);
		if (position.kind !== "present") return position;

		return declared(subscription, position, recorded);
	}

	private async first(
		subscription: Subscription,
		topic: TopicSettings,
	): Promise<PositionSettlement> {
		if (subscription.from === "retained") requireRetainingTopic(topic);

		return this.foundOrCreated(subscription, subscription.from);
	}

	private async foundOrCreated(
		subscription: Subscription,
		start: SubscriptionStart,
	): Promise<PositionSettlement> {
		const position = await this.positions[subscription.delivery].unrecorded(
			subscription,
			start,
		);
		if (position.kind !== "present") return position;

		const recorded = await this.record.writeIfAbsent(
			subscriptionEntry(subscription),
			(declaredAt) => SubscriptionEntry.of(subscription, declaredAt),
		);

		return declared(subscription, position, recorded);
	}
}

function declared(
	subscription: Subscription,
	position: PresentPosition,
	recorded: SubscriptionEntry,
): DeclaredPosition {
	return {
		kind: "declared",
		drift: driftFrom(position, {
			address: subscriptionEntry(subscription).address,
			recorded,
			own: SubscriptionEntry.settingsOf(subscription),
		}),
		terms: recordedTerms(position, recorded),
	};
}
