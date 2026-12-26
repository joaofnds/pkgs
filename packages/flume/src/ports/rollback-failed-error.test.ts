import { describe, expect, it } from "bun:test";

import { RollbackFailedError } from "../index";

describe(RollbackFailedError, () => {
	it("tells what failed first and what failed while undoing it", () => {
		const error = new RollbackFailedError({
			failure: new RangeError("reply timed out"),
			rollback: new Error("connection reset"),
		});

		expect(error.message).toBe(
			"the call failed (RangeError: reply timed out), and undoing what it had done failed too (Error: connection reset)",
		);
	});
});
