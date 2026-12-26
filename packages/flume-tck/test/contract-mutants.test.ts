import { describe, it } from "bun:test";

import { CONTRACT_CASE_TIMEOUT_MS } from "../src/broker-contract-tests";
import { failsUnderItsMutant } from "./fails-under-its-mutant";
import { mutatedCases } from "./mutated-cases";

describe("broker contract cases", () => {
	describe.each(Object.entries(mutatedCases))("%s", (_, cases) => {
		it.concurrent.each(cases)(
			"%s fails under its mutant",
			failsUnderItsMutant,
			CONTRACT_CASE_TIMEOUT_MS,
		);
	});
});
