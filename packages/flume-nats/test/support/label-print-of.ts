import { Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

export function labelPrintOf(topic: Topic): SubscriptionAddress {
	return new SubscriptionAddress({
		topic,
		namespace: "shipping",
		name: "label.print",
	});
}
