import { describe, expect, it } from "bun:test";
import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import {
	subscriptionEntrySubject,
	subscriptionOfEntrySubject,
} from "./nats-names";

describe(subscriptionOfEntrySubject, () => {
	it.each([
		["orders", "billing", "charge"],
		["shop.orders", "billing.eu", "charge.card"],
		["orders", "bill-ing", "charge-2"],
	])(
		"reads the subscription back from the entry subject of %s, %s, %s",
		(topic, namespace, name) => {
			const address = new SubscriptionAddress({
				topic: new Topic(topic),
				namespace,
				name,
			});

			const read = subscriptionOfEntrySubject(
				address.topic,
				subscriptionEntrySubject(address),
			);

			expect(read).toEqual(address);
		},
	);
});
