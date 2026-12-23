import { describe, it } from "bun:test";
import { CONTRACT_CASE_TIMEOUT_MS } from "../src/broker-contract-tests";
import { contractCases } from "../src/contract-cases";
import { mutants, refusalMutants } from "./contract-mutants";
import { failsUnderItsMutant } from "./fails-under-its-mutant";
import { mutated } from "./mutated";

describe("broker contract cases", () => {
	it.concurrent.each(mutated(mutants, contractCases))(
		"%s fails under its mutant",
		failsUnderItsMutant({ capsTopicBytes: true }),
		CONTRACT_CASE_TIMEOUT_MS,
	);

	describe("when the broker cannot cap a topic's bytes", () => {
		it.concurrent.each(mutated(refusalMutants, contractCases))(
			"%s fails under its mutant",
			failsUnderItsMutant({ capsTopicBytes: false }),
			CONTRACT_CASE_TIMEOUT_MS,
		);
	});
});
