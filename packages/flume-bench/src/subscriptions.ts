import { DeliveryMode } from "@joaofnds/flume";

import { LoadSubscription } from "./load-fleet";

export const SHARED_SUBSCRIPTIONS: readonly LoadSubscription[] = [
	{ name: "charge", delivery: DeliveryMode.Competing },
	{ name: "receipt", delivery: DeliveryMode.Competing },
];

export const BROADCAST_SUBSCRIPTION: LoadSubscription = {
	name: "cache",
	delivery: DeliveryMode.Broadcast,
};
