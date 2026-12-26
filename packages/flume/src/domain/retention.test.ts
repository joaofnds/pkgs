import { describe, expect, it } from "bun:test";

import { InvalidDeclarationError, Retention } from "../index";
import { anError } from "../test-support/an-error";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe(Retention, () => {
	it("defaults to untilAcknowledged with an age of 7 days", () => {
		expect(Retention.DEFAULT).toEqual(
			Retention.untilAcknowledged({ maxAgeMs: 7 * DAY }),
		);
	});

	describe.each([
		["untilAcknowledged", Retention.untilAcknowledged],
		["window", Retention.window],
	] as const)("%s", (strategy, retention) => {
		it.each([
			["1 minute", MINUTE],
			["365 days", 365 * DAY],
		])("accepts an age of %s, at the edge of its bounds", (_, maxAgeMs) => {
			expect(retention({ maxAgeMs })).toEqual({ strategy, maxAgeMs });
		});

		it.each(["maxEntries", "maxBytes"] as const)(
			"keeps a %s of 1, the least it may be",
			(limit) => {
				expect(retention({ maxAgeMs: DAY, [limit]: 1 })).toEqual({
					strategy,
					maxAgeMs: DAY,
					[limit]: 1,
				});
			},
		);

		describe.each(["maxEntries", "maxBytes"] as const)("%s", (limit) => {
			it.each([
				["zero", 0],
				["negative", -1],
				["a fraction", 1.5],
				["infinity", Infinity],
				["not a number", Number.NaN],
			])("refuses %s, below the least of 1", (_, value) => {
				expect(() => retention({ maxAgeMs: DAY, [limit]: value })).toThrow(
					anError(InvalidDeclarationError, { field: `retention.${limit}` }),
				);
			});
		});

		describe("when its age is outside its bounds of 1 minute to 365 days", () => {
			it.each([
				["just under 1 minute", MINUTE - 1],
				["just over 365 days", 365 * DAY + 1],
				["a fraction", MINUTE + 0.5],
				["infinity", Infinity],
				["not a number", Number.NaN],
			])("refuses an age of %s", (_, maxAgeMs) => {
				expect(() => retention({ maxAgeMs })).toThrow(
					anError(InvalidDeclarationError, { field: "retention.maxAgeMs" }),
				);
			});
		});

		describe("when given an option it does not know", () => {
			it("refuses it", () => {
				const misspelled = { maxAgeMs: DAY, maxEntry: 5 };

				expect(() => retention(misspelled)).toThrow(
					anError(InvalidDeclarationError, { field: "retention.maxEntry" }),
				);
			});
		});
	});
});
