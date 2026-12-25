import { describe, expect, it } from "bun:test";
import {
	type ConsumerFailureReason,
	DeliveryMode,
	SubscriptionEndedError,
} from "../index";

const MESSAGES: readonly [ConsumerFailureReason, string][] = [
	["permission", "lacks a permission it needs"],
	["lost", "is gone from the server"],
	["retired", "was retired"],
	["not-declared", "was never declared"],
	["invalid-record", "has a damaged record entry"],
	[
		"unsupported-record-version",
		"has a record entry that a newer version of flume wrote",
	],
	["failed", "could not read its events"],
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
				`subscription "charge" on topic "orders" ended (${reason}): it ${meaning}`,
			);
		},
	);
});
