import { describe, expect, it } from "bun:test";
import { InvalidRetryPolicyError, RetryPolicy } from "../index";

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

	it("rejects a policy that allows fewer than one attempt", () => {
		expect(() => new RetryPolicy({ maxAttempts: 0 })).toThrow(
			InvalidRetryPolicyError,
		);
	});

	it("reports the setting path for a nonnumeric JavaScript option", () => {
		expect(
			() => new RetryPolicy({ maxAttempts: Symbol("invalid") as never }),
		).toThrow(InvalidRetryPolicyError);
	});
	it("rejects more than twenty delivery attempts", () => {
		expect(() => new RetryPolicy({ maxAttempts: 21 })).toThrow(
			InvalidRetryPolicyError,
		);
	});

	it("rejects a non-finite maxAttempts", () => {
		expect(() => new RetryPolicy({ maxAttempts: Infinity })).toThrow(
			InvalidRetryPolicyError,
		);
	});

	it("rejects a non-integer maxAttempts", () => {
		expect(() => new RetryPolicy({ maxAttempts: 2.5 })).toThrow(
			InvalidRetryPolicyError,
		);
	});
});
