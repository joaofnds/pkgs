import { describe, expect, it } from "bun:test";
import { InvalidDeclarationError, RetryPolicy } from "../index";
import { anError } from "../test-support/an-error";
import { retryDelayMs } from "./retry-policy";

const highestJitter = 1 - Number.EPSILON;

describe(RetryPolicy, () => {
	it.each([1, 20])(
		"accepts %p attempts, at the edge of the range of 1 to 20",
		(maxAttempts) => {
			expect(new RetryPolicy({ maxAttempts }).maxAttempts).toBe(maxAttempts);
		},
	);

	describe("exhaustedBy", () => {
		it.each([
			{ maxAttempts: 1, deliveryCount: 1 },
			{ maxAttempts: 2, deliveryCount: 2 },
		])(
			"holds for a failure at delivery $deliveryCount of $maxAttempts",
			({ maxAttempts, deliveryCount }) => {
				expect(
					new RetryPolicy({ maxAttempts }).exhaustedBy(deliveryCount),
				).toBe(true);
			},
		);

		it("does not hold for a failure at delivery 1 of 2", () => {
			expect(new RetryPolicy({ maxAttempts: 2 }).exhaustedBy(1)).toBe(false);
		});
	});

	describe("pastLimit", () => {
		it.each([
			{ maxAttempts: 1, deliveryCount: 2 },
			{ maxAttempts: 2, deliveryCount: 3 },
		])(
			"holds for delivery $deliveryCount under $maxAttempts attempts",
			({ maxAttempts, deliveryCount }) => {
				expect(new RetryPolicy({ maxAttempts }).pastLimit(deliveryCount)).toBe(
					true,
				);
			},
		);

		it.each([1, 2])(
			"does not hold for delivery %p under as many attempts",
			(attempts) => {
				expect(
					new RetryPolicy({ maxAttempts: attempts }).pastLimit(attempts),
				).toBe(false);
			},
		);
	});

	describe(retryDelayMs, () => {
		it.each([
			{ deliveryCount: 1, leaseMs: 30_000, jitter: 0, delayMs: 500 },
			{
				deliveryCount: 1,
				leaseMs: 30_000,
				jitter: highestJitter,
				delayMs: 1_000,
			},
			{ deliveryCount: 2, leaseMs: 30_000, jitter: 0, delayMs: 1_000 },
			{
				deliveryCount: 3,
				leaseMs: 30_000,
				jitter: highestJitter,
				delayMs: 4_000,
			},
			{ deliveryCount: 6, leaseMs: 30_000, jitter: 0, delayMs: 15_000 },
			{
				deliveryCount: 6,
				leaseMs: 30_000,
				jitter: highestJitter,
				delayMs: 30_000,
			},
			{
				deliveryCount: 20,
				leaseMs: 5_000,
				jitter: highestJitter,
				delayMs: 5_000,
			},
		])(
			"waits $delayMs ms after delivery $deliveryCount on a $leaseMs ms lease at jitter $jitter",
			({ deliveryCount, leaseMs, jitter, delayMs }) => {
				expect(retryDelayMs({ deliveryCount, leaseMs, jitter })).toBe(delayMs);
			},
		);
	});

	describe("when given attempts outside the range of 1 to 20", () => {
		it.each([
			["0", 0],
			["21", 21],
			["a fraction", 2.5],
			["infinity", Infinity],
			["not a number", Number.NaN],
		])("refuses %s attempts", (_, maxAttempts) => {
			expect(() => new RetryPolicy({ maxAttempts })).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.maxAttempts",
				}),
			);
		});
	});

	describe("when its attempts are changed", () => {
		it("refuses the change", () => {
			const retry = new RetryPolicy({ maxAttempts: 3 });

			expect(() => Object.assign(retry, { maxAttempts: 99 })).toThrow(
				TypeError,
			);
		});
	});
});
