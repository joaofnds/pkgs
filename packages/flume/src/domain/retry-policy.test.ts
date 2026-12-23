import { describe, expect, it } from "bun:test";
import { InvalidDeclarationError, RetryPolicy } from "../index";
import { anError } from "../test-support/an-error";
import { retryDelayMs } from "./retry-policy";

const highestJitter = 1 - Number.EPSILON;

describe(RetryPolicy, () => {
	describe("exhaustedBy", () => {
		it.each([
			{ maxAttempts: 1, deliveryCount: 1, exhausted: true },
			{ maxAttempts: 2, deliveryCount: 1, exhausted: false },
			{ maxAttempts: 2, deliveryCount: 2, exhausted: true },
		])(
			"maxAttempts $maxAttempts is exhausted by a failure at delivery $deliveryCount → $exhausted",
			({ maxAttempts, deliveryCount, exhausted }) => {
				expect(
					new RetryPolicy({ maxAttempts }).exhaustedBy(deliveryCount),
				).toBe(exhausted);
			},
		);
	});

	describe("pastLimit", () => {
		it.each([
			{ maxAttempts: 1, deliveryCount: 1, past: false },
			{ maxAttempts: 1, deliveryCount: 2, past: true },
			{ maxAttempts: 2, deliveryCount: 2, past: false },
			{ maxAttempts: 2, deliveryCount: 3, past: true },
		])(
			"maxAttempts $maxAttempts puts delivery $deliveryCount past the limit → $past",
			({ maxAttempts, deliveryCount, past }) => {
				expect(new RetryPolicy({ maxAttempts }).pastLimit(deliveryCount)).toBe(
					past,
				);
			},
		);
	});

	it.each([1, 20])(
		"accepts %p attempts, at the edge of the range of 1 to 20",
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
	])("refuses %s attempts, outside the range of 1 to 20", (_, maxAttempts) => {
		expect(() => new RetryPolicy({ maxAttempts })).toThrow(
			anError(InvalidDeclarationError, {
				field: "subscription.maxAttempts",
			}),
		);
	});

	it("refuses a change to its attempts", () => {
		const retry = new RetryPolicy({ maxAttempts: 3 });

		expect(() => Object.assign(retry, { maxAttempts: 99 })).toThrow(TypeError);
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
});
