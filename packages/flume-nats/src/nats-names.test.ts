import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	ParkingAddress,
	RetryPolicy,
	Subscription,
	SubscriptionAddress,
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import {
	consumerName,
	instancePositionName,
	parkMessageId,
	positionName,
	subscriptionEntrySubject,
	subscriptionOfConsumer,
	subscriptionOfEntrySubject,
	subscriptionOfPosition,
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

describe(positionName, () => {
	const FIRST = "00000000000000aa";
	const SECOND = "00000000000000bb";

	function subscription(delivery: DeliveryMode): Subscription {
		return new Subscription({
			topic: new Topic("orders"),
			namespace: "billing.eu",
			name: "refresh-cache",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery,
		});
	}

	it("names a broadcast subscription's position after the instance reading it", () => {
		const sub = subscription(DeliveryMode.Broadcast);

		expect([positionName(sub, FIRST), positionName(sub, SECOND)]).toEqual([
			`billing_eu__refresh-cache__b__${FIRST}`,
			`billing_eu__refresh-cache__b__${SECOND}`,
		]);
	});

	it("names a competing subscription's position the same in every instance", () => {
		const sub = subscription(DeliveryMode.Competing);

		expect([positionName(sub, FIRST), positionName(sub, SECOND)]).toEqual([
			"billing_eu__refresh-cache",
			"billing_eu__refresh-cache",
		]);
	});
});

describe(subscriptionOfConsumer, () => {
	it.each([
		["orders", "billing", "charge"],
		["shop.orders", "billing.eu", "charge.card"],
		["orders", "bill-ing", "charge-2"],
	])(
		"reads the subscription back from the consumer name of %s, %s, %s",
		(topic, namespace, name) => {
			const address = new SubscriptionAddress({
				topic: new Topic(topic),
				namespace,
				name,
			});

			expect(
				subscriptionOfConsumer(address.topic, consumerName(address)),
			).toEqual(address);
		},
	);

	it.each(["billing", "billing__charge__extra", "Billing__charge", "__charge"])(
		"reads nothing from the consumer name %p no subscription has",
		(consumer) => {
			expect(
				subscriptionOfConsumer(new Topic("orders"), consumer),
			).toBeUndefined();
		},
	);
});

describe(subscriptionOfPosition, () => {
	const orders = new Topic("orders");
	const address = new SubscriptionAddress({
		topic: orders,
		namespace: "billing.eu",
		name: "refresh-cache",
	});

	it.each([
		["a competing consumer", consumerName(address)],
		[
			"one instance's broadcast consumer",
			instancePositionName({
				subscription: address,
				instanceId: "00000000000000aa",
			}),
		],
	])("reads the subscription whose position %s is", (_, consumer) => {
		expect(subscriptionOfPosition(orders, consumer)).toEqual(address);
	});

	it.each([
		"billing_eu__refresh-cache__x__00000000000000aa",
		"billing_eu__refresh-cache__b",
		"billing_eu__refresh-cache__b__00000000000000aa__extra",
		"billing_eu__refresh-cache__b__instance-a",
	])("reads nothing from the consumer name %p no position has", (consumer) => {
		expect(subscriptionOfPosition(orders, consumer)).toBeUndefined();
	});
});

describe(parkMessageId, () => {
	const source = { stream: "flume__orders", sequence: 7, storedAtMs: 1_000 };

	function parkingOf(names: {
		readonly namespace: string;
		readonly subscription: string;
	}) {
		return new ParkingAddress({
			topic: new Topic("orders"),
			namespace: names.namespace,
			subscription: names.subscription,
		});
	}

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
		"gives a park by namespace and subscription %p an id apart from one by %p",
		([firstNamespace, firstName], [secondNamespace, secondName]) => {
			const first = parkingOf({
				namespace: firstNamespace,
				subscription: firstName,
			});
			const second = parkingOf({
				namespace: secondNamespace,
				subscription: secondName,
			});

			expect(parkMessageId(first, source)).not.toBe(
				parkMessageId(second, source),
			);
		},
	);

	it.each([
		["source stream", { ...source, stream: "flume__orders__redrive" }],
		["message of a stream created again", { ...source, storedAtMs: 2_000 }],
		["position", { ...source, sequence: 8 }],
	])("gives a park from another %s another id", (_, other) => {
		const parking = parkingOf({
			namespace: "shipping",
			subscription: "label.print",
		});

		expect(parkMessageId(parking, source)).not.toBe(
			parkMessageId(parking, other),
		);
	});
});
