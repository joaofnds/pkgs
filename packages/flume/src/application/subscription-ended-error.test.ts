import { describe, expect, it } from "bun:test";

import {
	type ConsumerFailureReason,
	DeliveryMode,
	SubscriptionEndedError,
} from "../index";

const MESSAGES: readonly [ConsumerFailureReason, string][] = [
	["permission", "it lacks a permission it needs"],
	["lost", "it or its topic is gone from the server"],
	["retired", "it or its topic was retired"],
	["not-declared", "it or its topic was never declared"],
	["invalid-record", "it or its topic has a damaged record entry"],
	[
		"unsupported-record-version",
		"it or its topic has a record entry that a newer version of flume wrote",
	],
	["failed", "it hit a failure that trying again cannot fix"],
];

describe(SubscriptionEndedError, () => {
	it.each(MESSAGES)(
		"tells what %s means for the subscription",
		(reason, meaning) => {
			const error = new SubscriptionEndedError({
				topic: "orders",
				namespace: "billing",
				subscription: "charge",
				delivery: DeliveryMode.Competing,
				status: "terminal",
				reason,
			});

			expect(error.message).toBe(
				`subscription "charge" on topic "orders" ended (${reason}): ${meaning}`,
			);
		},
	);
});
