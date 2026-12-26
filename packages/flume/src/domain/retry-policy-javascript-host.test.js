import { describe, expect, it } from "bun:test";

import { RetryPolicy } from "../adapter";
import { InvalidDeclarationError } from "../index";
import { anError } from "../test-support/an-error";

describe(RetryPolicy, () => {
	it.each([["a symbol", Symbol("invalid")]])(
		"refuses %s attempts, outside the range of 1 to 20",
		(_, maxAttempts) => {
			expect(() => new RetryPolicy({ maxAttempts })).toThrow(
				anError(InvalidDeclarationError, {
					field: "subscription.retry.maxAttempts",
				}),
			);
		},
	);
});
