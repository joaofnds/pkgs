import { describe, expect, it } from "bun:test";
import { assertClaim } from "../src/assert-claim";
import { ContractViolationError } from "../src/contract-violation-error";

describe(assertClaim, () => {
	describe("when the observed value equals the expected one", () => {
		it("holds", () => {
			expect(() =>
				assertClaim({
					claim: "the body arrives byte for byte",
					actual: Uint8Array.of(1),
					expected: Uint8Array.of(1),
				}),
			).not.toThrow();
		});
	});

	describe("when they differ", () => {
		it("names the claim and both values", () => {
			expect(() =>
				assertClaim({
					claim: "each event is handled once",
					actual: [1, 1, 2],
					expected: [1, 2],
				}),
			).toThrow(
				expect.objectContaining({
					constructor: ContractViolationError,
					claim: "each event is handled once",
					actual: [1, 1, 2],
					expected: [1, 2],
					message:
						"each event is handled once: expected [ 1, 2 ], received [ 1, 1, 2 ]",
				}),
			);
		});
	});
});
