import { describe, expect, it } from "bun:test";
import {
	InvalidFlumeConfigurationError,
	RetryDelayOptions,
	RetryDelaySettings,
} from "../index";
import { anError } from "../test-support/an-error";

describe(RetryDelaySettings, () => {
	it("defaults to doc-55's capped curve of 1 s initial, multiplier 2, 100 s cap and lower jitter fraction 0.5", () => {
		const settings = new RetryDelaySettings();

		expect(settings).toEqual(
			expect.objectContaining({
				initialMs: 1_000,
				multiplier: 2,
				maximumMs: 100_000,
				jitterLowerFraction: 0.5,
			}),
		);
	});

	it.each<[string, RetryDelayOptions]>([
		["an initial interval of 2 ms", { initialMs: 2 }],
		["an initial interval of 100000 ms", { initialMs: 100_000 }],
		["a maximum interval equal to the initial interval", { maximumMs: 1_000 }],
		["a maximum interval of 300000 ms", { maximumMs: 300_000 }],
		["a multiplier of 1", { multiplier: 1 }],
		["a multiplier of 4", { multiplier: 4 }],
		["a lower jitter fraction of 0.25", { jitterLowerFraction: 0.25 }],
		["a lower jitter fraction of 0.75", { jitterLowerFraction: 0.75 }],
	])("accepts %s, at the edge of doc-55's qualified range", (_, options) => {
		expect(new RetryDelaySettings(options)).toMatchObject(options);
	});

	describe("when a value leaves doc-55's qualified range", () => {
		it.each<[string, RetryDelayOptions, string]>([
			["an initial interval of 1 ms", { initialMs: 1 }, "initialMs"],
			[
				"an initial interval of 100001 ms",
				{ initialMs: 100_001, maximumMs: 300_000 },
				"initialMs",
			],
			["a fractional initial interval", { initialMs: 1_000.5 }, "initialMs"],
			[
				"a maximum interval below the initial interval",
				{ maximumMs: 999 },
				"maximumMs",
			],
			["a maximum interval of 300001 ms", { maximumMs: 300_001 }, "maximumMs"],
			["a multiplier below 1", { multiplier: 0.99 }, "multiplier"],
			["a multiplier above 4", { multiplier: 4.01 }, "multiplier"],
			["a multiplier that is not a number", { multiplier: NaN }, "multiplier"],
			[
				"a lower jitter fraction below 0.25",
				{ jitterLowerFraction: 0.24 },
				"jitterLowerFraction",
			],
			[
				"a lower jitter fraction above 0.75",
				{ jitterLowerFraction: 0.76 },
				"jitterLowerFraction",
			],
			[
				"an initial interval whose jitter collapses at millisecond resolution",
				{ initialMs: 2, jitterLowerFraction: 0.75 },
				"initialMs",
			],
		])("refuses %s", (_, options, field) => {
			const construct = () => new RetryDelaySettings(options);

			expect(construct).toThrow(
				anError(InvalidFlumeConfigurationError, {
					field: `subscription.retryDelay.${field}`,
				}),
			);
		});
	});
});
