import { describe, expect, it } from "bun:test";

import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { anError } from "../test-support/an-error";
import { outageBufferHold } from "./outage-buffer-hold";

describe(outageBufferHold, () => {
	it.each([0, 1, 2_147_483_647])(
		"takes %p ms, at the edge of its range",
		(inputMs) => {
			expect(outageBufferHold(inputMs)).toBe(inputMs);
		},
	);

	describe("when the host sets none", () => {
		it("holds nothing", () => {
			expect(outageBufferHold(undefined)).toBe(0);
		});
	});

	describe("when the host sets one outside its range", () => {
		it.each([-1, 2_147_483_648, 1_000.5, Number.NaN])(
			"refuses %p ms",
			(inputMs) => {
				expect(() => outageBufferHold(inputMs)).toThrow(
					anError(InvalidFlumeConfigurationError, { field: "outageBufferMs" }),
				);
			},
		);
	});
});
