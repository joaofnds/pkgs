import { describe, expect, it } from "bun:test";

import { RetireRejectedError, type RetireRejection } from "../index";

const REJECTIONS: readonly [RetireRejection, string][] = [
	[
		{ reason: "not-declared" },
		'retire of topic "orders" rejected (not-declared): no service has declared it, so check the name',
	],
	[
		{ reason: "not-owner", owner: "shipping" },
		'retire of topic "orders" rejected (not-owner): namespace "shipping" owns it, so retire it from there',
	],
	[
		{
			reason: "active-subscriptions",
			activeSubscriptions: [
				{ topic: "orders", namespace: "billing", subscription: "charge" },
				{ topic: "orders", namespace: "analytics", subscription: "report" },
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
