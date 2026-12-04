import { describe, expect, it } from "bun:test";
import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import { groupName, subscriptionOfGroup } from "./redis-keys";

describe(subscriptionOfGroup, () => {
	it.each([
		["orders", "billing", "charge"],
		["shop.orders", "billing.eu", "charge.card"],
		["orders", "bill-ing", "charge-2"],
	])(
		"reads the subscription back from the group name of %s, %s, %s",
		(topic, namespace, name) => {
			const address = new SubscriptionAddress({
				topic: new Topic(topic),
				namespace,
				name,
			});

			const read = subscriptionOfGroup(address.topic, groupName(address));

			expect(read).toEqual(address);
		},
	);
});
