import { describe, expect, it } from "bun:test";
import { DeliveryBackoff } from "../../domain/delivery-settings";
import { InvalidFlumeConfigurationError } from "../../domain/invalid-flume-configuration-error";
import { FakeRecoveryTime } from "../../test-support/fake-recovery-time";
import { BackoffFallback, RetryDelayPolicy } from "./retry-delay-policy";

describe(RetryDelayPolicy, () => {
	it.each([0, -1, NaN, Infinity])(
		"refuses an invalid delivery count %p",
		(attempt) => {
			expect(() => new RetryDelayPolicy().delay("jobs", attempt)).toThrow(
				expect.objectContaining({
					constructor: InvalidFlumeConfigurationError,
					field: "retry.attempt",
				}),
			);
		},
	);
	it("applies the first and capped equal-jitter intervals to one-based broker counts", () => {
		const time = new FakeRecoveryTime();
		const policy = new RetryDelayPolicy({}, {}, time);
		expect([1, 2, 20].map((count) => policy.delay("jobs", count))).toEqual([
			500, 1000, 50000,
		]);
		time.sample = 0.9999999;
		expect([1, 2, 20].map((count) => policy.delay("jobs", count))).toEqual([
			1000, 2000, 100000,
		]);
	});
	it("samples both integer delays for the minimum capped parking interval", () => {
		const time = new FakeRecoveryTime();
		const policy = new RetryDelayPolicy(
			{ initialMs: 2, maximumMs: 2 },
			{},
			time,
		);
		const delays = [0.01, 0.25, 0.5, 0.75, 0.99].map((sample) => {
			time.sample = sample;
			return policy.delay("parking", 8);
		});
		expect(delays).toEqual([1, 1, 2, 2, 2]);
	});
	it.each([
		["invalid-delay", (): number => -1],
		[
			"hook-threw",
			() => {
				throw new Error("bad hook");
			},
		],
		[
			"async-result",
			(): Promise<never> => Promise.reject(new Error("unexpected promise")),
		],
	] as const)(
		"falls back after %s and accepts a later valid decision",
		async (reason, invalid) => {
			const time = new FakeRecoveryTime();
			const diagnostics: BackoffFallback[] = [];
			const policy = new RetryDelayPolicy(
				{ initialMs: 100 },
				{
					backoff: (({ attempt }) =>
						attempt < 3 ? invalid() : 10) as DeliveryBackoff,
					onBackoffFallback: (r) => diagnostics.push(r),
				},
				time,
			);
			expect([1, 2, 3].map((count) => policy.delay("jobs", count))).toEqual([
				50, 100, 5,
			]);
			expect(diagnostics).toEqual([reason]);
			await time.advance(60000);
			expect(policy.delay("jobs", 1)).toBe(50);
			expect(diagnostics).toEqual([reason, reason]);
		},
	);
	it("supplies frozen delivery and failure metadata to a trusted hook", () => {
		const contexts: unknown[] = [];
		const policy = new RetryDelayPolicy(
			{},
			{
				backoff: (context) => {
					contexts.push([
						context,
						Object.isFrozen(context),
						Object.isFrozen(context.failure),
					]);
					return undefined;
				},
			},
			new FakeRecoveryTime(),
		);
		expect(policy.delay("orders", 2, new Error("transient"))).toBe(1000);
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
});
