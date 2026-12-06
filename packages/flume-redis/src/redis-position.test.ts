import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	SubscriptionAddress,
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import {
	instancePositionOfGroup,
	positionOf,
	subscriptionOfPosition,
} from "./redis-position";

const FIRST = "00000000000000aa";
const SECOND = "00000000000000bb";

function subscription(delivery: DeliveryMode): Subscription {
	return new Subscription({
		topic: new Topic("orders"),
		namespace: "billing",
		name: "refresh-cache",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery,
	});
}

describe(positionOf, () => {
	it("reads a broadcast subscription through a group of the instance's own, as the instance", () => {
		const sub = subscription(DeliveryMode.Broadcast);

		expect([positionOf(sub, FIRST), positionOf(sub, SECOND)]).toEqual([
			{
				group: `billing:refresh-cache:b:${FIRST}`,
				consumer: FIRST,
			},
			{
				group: `billing:refresh-cache:b:${SECOND}`,
				consumer: SECOND,
			},
		]);
	});

	it("reads a competing subscription through one group and consumer every instance shares", () => {
		const sub = subscription(DeliveryMode.Competing);

		const shared = {
			group: "billing:refresh-cache",
			consumer: "competing",
		};

		expect([positionOf(sub, FIRST), positionOf(sub, SECOND)]).toEqual([
			shared,
			shared,
		]);
	});
});

describe(instancePositionOfGroup, () => {
	const orders = new Topic("orders");

	it("reads the subscription and instance of a broadcast group", () => {
		const { group } = positionOf(subscription(DeliveryMode.Broadcast), FIRST);

		expect(instancePositionOfGroup(orders, group)).toEqual({
			subscription: new SubscriptionAddress({
				topic: orders,
				namespace: "billing",
				name: "refresh-cache",
			}),
			instanceId: FIRST,
		});
	});

	it.each([
		["a competing group", "billing:refresh-cache"],
		[
			"a group with a name past the instance",
			`billing:refresh-cache:b:${FIRST}:x`,
		],
		["a group of another kind", `billing:refresh-cache:x:${FIRST}`],
		["a group named after no instance", "billing:refresh-cache:b:instance-a"],
	])("reads no instance position from %s", (_, group) => {
		expect(instancePositionOfGroup(orders, group)).toBeUndefined();
	});
});

describe(subscriptionOfPosition, () => {
	const orders = new Topic("orders");
	const refreshCache = new SubscriptionAddress({
		topic: orders,
		namespace: "billing",
		name: "refresh-cache",
	});

	it.each([
		["a competing group", DeliveryMode.Competing],
		["one instance's broadcast group", DeliveryMode.Broadcast],
	])("reads the subscription whose position %s is", (_, delivery) => {
		const { group } = positionOf(subscription(delivery), FIRST);

		expect(subscriptionOfPosition(orders, group)).toEqual(refreshCache);
	});

	it.each([
		["a group of another kind", `billing:refresh-cache:x:${FIRST}`],
		["a group named after no instance", "billing:refresh-cache:b:Instance-A"],
	])("reads no subscription from %s", (_, group) => {
		expect(subscriptionOfPosition(orders, group)).toBeUndefined();
	});
});
