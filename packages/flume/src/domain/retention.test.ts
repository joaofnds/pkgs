import { describe, expect, it } from "bun:test";
import { InvalidDeclarationError, Retention } from "../index";
import { anError } from "../test-support/an-error";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

describe(Retention, () => {
	describe.each([
		["untilAcknowledged", Retention.untilAcknowledged],
		["window", Retention.window],
	] as const)("%s", (strategy, retention) => {
		it.each([
			["1 minute", MINUTE],
			["365 days", 365 * DAY],
		])(
			"accepts an age of %s, at the edge of doc-79's bounds",
			(_, maxAgeMs) => {
				expect(retention({ maxAgeMs })).toEqual({ strategy, maxAgeMs });
			},
		);

		it.each([
			["just under 1 minute", MINUTE - 1],
			["just over 365 days", 365 * DAY + 1],
			["a fraction", MINUTE + 0.5],
			["infinity", Infinity],
			["not a number", Number.NaN],
			["a string", "60000" as never],
		])(
			"refuses an age of %s, outside doc-79's bounds of 1 minute to 365 days",
			(_, maxAgeMs) => {
				expect(() => retention({ maxAgeMs })).toThrow(
					anError(InvalidDeclarationError, { field: "retention.maxAgeMs" }),
				);
			},
		);
	});

	it("defaults to untilAcknowledged with an age of 7 days", () => {
		expect(Retention.DEFAULT).toEqual(
			Retention.untilAcknowledged({ maxAgeMs: 7 * DAY }),
		);
	});
});
