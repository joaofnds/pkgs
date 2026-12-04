import { describe, expect, it } from "bun:test";
import { SubscriptionAddress, Topic } from "@joaofnds/flume";
import {
	consumerName,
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

	it.each([
		"flume_topology.sub.orders.billing",
		"flume_topology.sub.orders.billing.charge.extra",
		"flume_topology.sub.orders.Billing.charge",
		"flume_topology.sub.orders..charge",
		"flume_topology.sub.orders.billing__x.charge",
	])(
		"reads nothing from the subject %p no subscription's entry has",
		(subject) => {
			expect(
				subscriptionOfEntrySubject(new Topic("orders"), subject),
			).toBeUndefined();
		},
	);
});

describe(consumerName, () => {
	it.each([
		[
			["a.b", "c"],
			["a", "b.c"],
		],
		[
			["a.b.c", "d"],
			["a.b", "c.d"],
		],
	])(
		"gives namespace and subscription %p a name apart from %p",
		([firstNamespace, firstName], [secondNamespace, secondName]) => {
			const topic = new Topic("orders");
			const first = new SubscriptionAddress({
				topic,
				namespace: firstNamespace,
				name: firstName,
			});
			const second = new SubscriptionAddress({
				topic,
				namespace: secondNamespace,
				name: secondName,
			});

			expect(consumerName(first)).not.toBe(consumerName(second));
		},
	);
});
