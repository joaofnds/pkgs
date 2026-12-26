import { describe, expect, it } from "bun:test";

import { EventId, Topic } from "@joaofnds/flume";
import { SubscriptionAddress } from "@joaofnds/flume/adapter";

import {
	acknowledgedTrimKey,
	groupName,
	maybeSubscriptionOfGroup,
	publishMarkerKey,
	sweepLockKey,
	topicStreamKey,
} from "./redis-keys";

describe(maybeSubscriptionOfGroup, () => {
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

			const read = maybeSubscriptionOfGroup(address.topic, groupName(address));

			expect(read).toEqual(address);
		},
	);

	it.each(["orders", "x", ":charge", "billing:", "Billing:charge", "a:b:c"])(
		"reads nothing from the member %p no subscription's group name has",
		(group) => {
			expect(
				maybeSubscriptionOfGroup(new Topic("orders"), group),
			).toBeUndefined();
		},
	);
});

describe(acknowledgedTrimKey, () => {
	it("names the stream it guards within the topic's hash tag", () => {
		const topic = new Topic("orders");

		expect(acknowledgedTrimKey(topic, topicStreamKey(topic))).toBe(
			"flume:{orders}:acktrim:flume:{orders}:stream",
		);
	});
});

describe(sweepLockKey, () => {
	it("names the topic's sweep lock within the topic's hash tag", () => {
		expect(sweepLockKey(new Topic("orders"))).toBe("flume:{orders}:sweep");
	});
});

describe(publishMarkerKey, () => {
	it("names the producing namespace and event id within the topic's hash tag", () => {
		const key = publishMarkerKey(
			new Topic("orders"),
			new EventId({ producer: "billing", value: "order:42" }),
		);

		expect(key).toBe("flume:{orders}:emit:billing:order:42");
	});
});
