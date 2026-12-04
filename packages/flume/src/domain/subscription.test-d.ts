import { DeliveryMode } from "./delivery-mode";
import { ParkingAddress } from "./parking-address";
import { RetryPolicy } from "./retry-policy";
import { Subscription } from "./subscription";

export function subscriptionOnParkingAddress(
	parking: ParkingAddress,
): Subscription {
	return new Subscription({
		// @ts-expect-error A subscription consumes a live topic, never a parking address.
		topic: parking,
		namespace: "billing",
		name: "parked",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
}
