import { describe, expect, it } from "bun:test";
import { InvalidRetryPolicyError, RetryPolicy } from "../index";
import { anError } from "../test-support/an-error";

describe(RetryPolicy, () => {
	describe("exhaustedBy", () => {
		it.each([
			{ maxAttempts: 1, deliveryCount: 1, exhausted: false },
			{ maxAttempts: 1, deliveryCount: 2, exhausted: true },
			{ maxAttempts: 2, deliveryCount: 1, exhausted: false },
			{ maxAttempts: 2, deliveryCount: 2, exhausted: false },
			{ maxAttempts: 2, deliveryCount: 3, exhausted: true },
		])(
			"maxAttempts $maxAttempts is exhausted by delivery $deliveryCount → $exhausted",
			({ maxAttempts, deliveryCount, exhausted }) => {
				expect(
					new RetryPolicy({ maxAttempts }).exhaustedBy(deliveryCount),
				).toBe(exhausted);
			},
		);
	});

	it.each([1, 20])(
		"accepts %p attempts, at the edge of doc-79's range of 1 to 20",
		(maxAttempts) => {
			expect(new RetryPolicy({ maxAttempts }).maxAttempts).toBe(maxAttempts);
		},
	);

	it.each([
		["0", 0],
		["21", 21],
		["a fraction", 2.5],
		["infinity", Infinity],
		["not a number", Number.NaN],
		["a symbol", Symbol("invalid") as never],
	])(
		"refuses %s attempts, outside doc-79's range of 1 to 20",
		(_, maxAttempts) => {
			expect(() => new RetryPolicy({ maxAttempts })).toThrow(
				anError(InvalidRetryPolicyError, {
					field: "subscription.maxAttempts",
				}),
			);
		},
	);
});
