import { Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

export function billingSubscription(
	topic: Topic,
	name: string,
): SubscriptionAddress {
	return new SubscriptionAddress({ topic, namespace: "billing", name });
}
