import { describe, expect, it } from "bun:test";
import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { anError } from "../test-support/an-error";
import { publishDeadline } from "./publish-deadline";

describe(publishDeadline, () => {
	it("is 5 s when the host sets none", () => {
		expect(publishDeadline(undefined)).toBe(5_000);
	});

	it.each([100, 10_000])("takes %p ms, at the edge of its range", (inputMs) => {
		expect(publishDeadline(inputMs)).toBe(inputMs);
	});

	it.each([99, 10_001, 1_000.5, Number.NaN])("refuses %p ms", (inputMs) => {
		expect(() => publishDeadline(inputMs)).toThrow(
			anError(InvalidFlumeConfigurationError, { field: "publishDeadlineMs" }),
		);
	});
});
