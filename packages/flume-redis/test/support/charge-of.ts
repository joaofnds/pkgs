import { SubscriptionAddress, Topic } from "@joaofnds/flume";

export function chargeOf(topic: Topic): SubscriptionAddress {
	return new SubscriptionAddress({
		topic,
		namespace: "billing",
		name: "charge",
	});
}
