import { describe, expect, it } from "bun:test";
import { StopFailedError } from "../index";

describe(StopFailedError, () => {
	it("tells what each failure was", () => {
		const error = new StopFailedError([
			new RangeError("reply timed out"),
			new Error("connection reset"),
		]);

		expect(error.message).toBe(
			"stopping failed in 2 ways: RangeError: reply timed out; Error: connection reset",
		);
	});
});
