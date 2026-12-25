import { describe, expect, it } from "bun:test";
import { SubscriptionAddress } from "../adapter";
import { RetireRejectedError, type RetireRejection, Topic } from "../index";

const orders = new Topic("orders");

const REJECTIONS: readonly [RetireRejection, string][] = [
	[
		{ reason: "not-declared" },
		'retire of topic "orders" rejected (not-declared): nothing was declared under that name',
	],
	[
		{ reason: "not-owner", owner: "shipping" },
		'retire of topic "orders" rejected (not-owner): namespace "shipping" owns it, so retire it from there',
	],
	[
		{
			reason: "active-subscriptions",
			activeSubscriptions: [
				new SubscriptionAddress({
					topic: orders,
					namespace: "billing",
					name: "charge",
				}),
				new SubscriptionAddress({
					topic: orders,
					namespace: "analytics",
					name: "report",
				}),
			],
		},
		'retire of topic "orders" rejected (active-subscriptions): retire its active subscriptions first, which are "charge" in namespace "billing", "report" in namespace "analytics"',
	],
];

describe(RetireRejectedError, () => {
	it.each(REJECTIONS)(
		"tells what stands in the way of %j",
		(rejection, message) => {
			const error = new RetireRejectedError({ topic: "orders" }, rejection);

			expect(error.message).toBe(message);
		},
	);
});
