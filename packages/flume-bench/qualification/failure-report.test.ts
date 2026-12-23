import { describe, expect, it } from "bun:test";
import { disposalFailure } from "./disposal-failure";
import { describeFailure } from "./failure-report";

describe(describeFailure, () => {
	it("prints an error with its message", () => {
		const failure = new Error("broker unreachable");

		expect(describeFailure(failure)).toContain("broker unreachable");
	});

	describe("when a cleanup refused several times", () => {
		it("prints every refusal", async () => {
			const refusals = [
				"fixture close refused",
				"oracle close refused",
				"fleet close refused",
			];

			const report = describeFailure(await disposalFailure(refusals));

			expect(refusals.filter((refusal) => report.includes(refusal))).toEqual(
				refusals,
			);
		});
	});
});
