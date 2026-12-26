import { describe, expect, it } from "bun:test";

import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { anError } from "../test-support/an-error";
import { publishDeadline } from "./publish-deadline";

describe(publishDeadline, () => {
	it.each([100, 10_000])("takes %p ms, at the edge of its range", (inputMs) => {
		expect(publishDeadline(inputMs)).toBe(inputMs);
	});

	describe("when the host sets none", () => {
		it("is 5 s", () => {
			expect(publishDeadline(undefined)).toBe(5_000);
		});
	});

	describe("when the host sets one outside its range", () => {
		it.each([99, 10_001, 1_000.5, Number.NaN])("refuses %p ms", (inputMs) => {
			expect(() => publishDeadline(inputMs)).toThrow(
				anError(InvalidFlumeConfigurationError, { field: "publishDeadlineMs" }),
			);
		});
	});
});
