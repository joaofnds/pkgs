import { SubscriptionAddress, Topic } from "@joaofnds/flume";

export function billingSubscription(
	topic: Topic,
	name: string,
): SubscriptionAddress {
	return new SubscriptionAddress({ topic, namespace: "billing", name });
}
