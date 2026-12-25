import { InvalidDeclarationError } from "../domain/invalid-declaration-error";
import { SubscriptionAddress } from "../domain/subscription-address";
import { TopicSettings } from "../domain/topic-entry";
import { describeSubscription } from "../domain/topology-target";

export function requireRetainingTopic(
	subscription: SubscriptionAddress,
	{ strategy }: Pick<TopicSettings, "strategy">,
): void {
	if (strategy !== "window") {
		throw new InvalidDeclarationError({
			field: "subscription.from",
			requirement: `new for ${describeSubscription(subscription)}, unless that topic keeps its events with Retention.window`,
		});
	}
}
