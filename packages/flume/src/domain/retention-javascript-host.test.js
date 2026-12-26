import { describe, expect, it } from "bun:test";

import { InvalidDeclarationError, Retention } from "../index";
import { anError } from "../test-support/an-error";

const DAY = 24 * 60 * 60_000;

describe(Retention, () => {
	describe.each([
		["untilAcknowledged", Retention.untilAcknowledged],
		["window", Retention.window],
	])("%s", (_, retention) => {
		it.each([
			["a string", "60000"],
			["missing", undefined],
		])(
			"refuses an age of %s, outside its bounds of 1 minute to 365 days",
			(_, maxAgeMs) => {
				expect(() => retention({ maxAgeMs })).toThrow(
					anError(InvalidDeclarationError, { field: "retention.maxAgeMs" }),
				);
			},
		);

		describe.each(["maxEntries", "maxBytes"])("%s", (limit) => {
			it.each([["a string", "1"]])(
				"refuses %s, below the least of 1",
				(_, value) => {
					expect(() => retention({ maxAgeMs: DAY, [limit]: value })).toThrow(
						anError(InvalidDeclarationError, { field: `retention.${limit}` }),
					);
				},
			);
		});
	});
});
