import { DeliveryMode } from "./delivery-mode";
import { RetryPolicy } from "./retry-policy";
import { Subscription } from "./subscription";
import { SubscriptionAddress } from "./subscription-address";

export function subscriptionOnAnother(
	parked: SubscriptionAddress,
): Subscription {
	return new Subscription({
		// @ts-expect-error A subscription consumes a live topic, never another subscription's parking.
		topic: parked,
		namespace: "billing",
		name: "parked",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
}
