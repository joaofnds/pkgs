import { Subscription } from "../domain/subscription";
import { SubscriptionObservation } from "../ports/probe";

export function observeSubscription(
	sub: Subscription,
): SubscriptionObservation {
	return Object.freeze({
		topic: sub.topic.name,
		namespace: sub.namespace,
		name: sub.name,
		delivery: sub.delivery,
	});
}
