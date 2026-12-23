import { SubscriptionAddress, Topic } from "@joaofnds/flume";

export function labelPrintOf(topic: Topic): SubscriptionAddress {
	return new SubscriptionAddress({
		topic,
		namespace: "shipping",
		name: "label.print",
	});
}
