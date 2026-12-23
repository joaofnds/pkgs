import { Subscription } from "../domain/subscription";
import { SubscriptionObservation } from "../ports/probe";
import { subscriptionSource } from "./entry-source";

export function observeSubscription(
	sub: Subscription,
): SubscriptionObservation {
	return Object.freeze({ ...subscriptionSource(sub), delivery: sub.delivery });
}
