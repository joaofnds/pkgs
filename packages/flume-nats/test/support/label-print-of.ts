import { SubscriptionAddress, Topic } from "@joaofnds/flume";

/** The subscription `declaration` declares on the topic. */
export function labelPrintOf(topic: Topic): SubscriptionAddress {
	return new SubscriptionAddress({
		topic,
		namespace: "shipping",
		name: "label.print",
	});
}
