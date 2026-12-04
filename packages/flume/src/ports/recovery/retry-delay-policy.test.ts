import { describe, expect, it } from "bun:test";
import {
	DeliveryBackoff,
	RetryDelayOptions,
	RetryDelaySettings,
} from "../../domain/delivery-settings";
import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { anError } from "../../test-support/an-error";
import { FakeClock } from "../../testing/fake-clock";
import { FakeRandom } from "../../testing/fake-random";
import { BackoffFallback } from "./backoff-fallback";
import { RetryDelayPolicy } from "./retry-delay-policy";

function policy(props: {
	random?: FakeRandom;
	clock?: FakeClock;
	settings?: RetryDelayOptions;
	backoff?: DeliveryBackoff;
}): RetryDelayPolicy {
	return new RetryDelayPolicy(
		props.clock ?? new FakeClock(),
		props.random ?? new FakeRandom(0),
		new RetryDelaySettings(props.settings),
		props.backoff,
	);
}

describe(RetryDelayPolicy, () => {
	const lowestJitter = 0;

	it.each([
		[1, 500],
		[2, 1000],
		[20, 50000],
	])("delays attempt %p by %p ms at the lowest jitter", (attempt, delayMs) => {
		const random = new FakeRandom(lowestJitter);

		expect(policy({ random }).delay("jobs", attempt)).toBe(delayMs);
	});

	it.each([
		[1, 1000],
		[2, 2000],
		[20, 100000],
	])("delays attempt %p by %p ms at the highest jitter", (attempt, delayMs) => {
		const random = new FakeRandom(0.9999999);

		expect(policy({ random }).delay("jobs", attempt)).toBe(delayMs);
	});

	it.each([
		[0.01, 1],
		[0.25, 1],
		[0.5, 2],
		[0.75, 2],
		[0.99, 2],
	])(
		"draws a %p jitter fraction of a 2 ms cap as %p ms",
		(fraction, delayMs) => {
			const random = new FakeRandom(fraction);
			const settings = { initialMs: 2, maximumMs: 2 };

			expect(policy({ random, settings }).delay("parking", 8)).toBe(delayMs);
		},
	);

	it("supplies frozen delivery and failure metadata to a trusted hook", () => {
		const contexts: unknown[] = [];
		const backoff: DeliveryBackoff = (context) => {
			contexts.push([
				context,
				Object.isFrozen(context),
				Object.isFrozen(context.failure),
			]);
			return undefined;
		};

		policy({ backoff }).delay("orders", 2, new Error("transient"));

		expect(contexts).toEqual([
			[
				{
					owner: "orders",
					attempt: 2,
					failure: { name: "Error", message: "transient" },
				},
				true,
				true,
			],
		]);
	});

	describe("when the backoff hook fails", () => {
		const failures: [BackoffFallback, DeliveryBackoff][] = [
			["invalid-delay", () => -1],
			[
				"hook-threw",
				() => {
					throw new Error("bad hook");
				},
			],
		];

		it.each(failures)("falls back to the curve after %s", (_, backoff) => {
			const random = new FakeRandom(lowestJitter);
			const settings = { initialMs: 100 };

			expect(policy({ random, settings, backoff }).delay("jobs", 1)).toBe(50);
		});

		it.each(failures)("reports %s at most once a minute", (reason, backoff) => {
			const reported: BackoffFallback[] = [];
			const report = (reason: BackoffFallback) => reported.push(reason);
			const delays = policy({
				backoff,
			});

			delays.delay("jobs", 1, undefined, report);
			delays.delay("jobs", 2, undefined, report);

			expect(reported).toEqual([reason]);
		});

		it.each(failures)(
			"keeps %s quiet for the rest of the minute",
			(reason, backoff) => {
				const clock = new FakeClock();
				const reported: BackoffFallback[] = [];
				const report = (reason: BackoffFallback) => reported.push(reason);
				const delays = policy({
					clock,
					backoff,
				});
				delays.delay("jobs", 1, undefined, report);

				clock.advance(59_999);
				delays.delay("jobs", 1, undefined, report);

				expect(reported).toEqual([reason]);
			},
		);

		it.each(failures)(
			"reports %s again a minute later when the wall clock stepped back",
			(reason, backoff) => {
				const clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
				const reported: BackoffFallback[] = [];
				const report = (reason: BackoffFallback) => reported.push(reason);
				const delays = policy({
					clock,
					backoff,
				});
				delays.delay("jobs", 1, undefined, report);
				clock.set(new Date("2026-06-18T11:00:00.000Z"));

				clock.advance(60_000);
				delays.delay("jobs", 1, undefined, report);

				expect(reported).toEqual([reason, reason]);
			},
		);

		it.each(failures)("reports %s again a minute later", (reason, backoff) => {
			const clock = new FakeClock();
			const reported: BackoffFallback[] = [];
			const report = (reason: BackoffFallback) => reported.push(reason);
			const delays = policy({
				clock,
				backoff,
			});
			delays.delay("jobs", 1, undefined, report);

			clock.advance(60_000);
			delays.delay("jobs", 1, undefined, report);

			expect(reported).toEqual([reason, reason]);
		});

		it("accepts a valid decision after an invalid one", () => {
			const random = new FakeRandom(lowestJitter);
			const settings = { initialMs: 100 };
			const backoff: DeliveryBackoff = ({ attempt }) =>
				attempt === 1 ? -1 : 10;
			const delays = policy({ random, settings, backoff });
			delays.delay("jobs", 1);

			expect(delays.delay("jobs", 2)).toBe(5);
		});
	});

	describe("when the delivery count is invalid", () => {
		it.each([0, -1, NaN, Infinity])("refuses %p", (attempt) => {
			expect(() => policy({}).delay("jobs", attempt)).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: "retry.attempt",
				}),
			);
		});
	});
});
