import { describe, expect, it } from "bun:test";
import { CONTRACT_CASE_TIMEOUT_MS } from "../src/broker-contract-tests";
import { ConditionTimeoutError } from "../src/condition-timeout-error";
import { ContractCase } from "../src/contract-case";
import { contractCases } from "../src/contract-cases";
import { ContractViolationError } from "../src/contract-violation-error";
import { runContractCase } from "../src/run-contract-case";
import { Mutant, mutants, refusalMutants } from "./contract-mutants";
import { fakeBrokerServer } from "./fake-broker-server";
import { rejectionOf } from "./rejection-of";

function failedOn(failure: unknown): unknown {
	if (failure instanceof ConditionTimeoutError) return failure.condition;
	if (failure instanceof ContractViolationError) return failure.claim;

	return failure;
}

/** Pairs each case of `cases` with its mutant in `registry`. */
function mutated<Name extends string>(
	registry: Record<Name, Mutant>,
	cases: Record<Name, ContractCase>,
): [Name, Mutant, ContractCase][] {
	return (Object.keys(registry) as Name[]).map((name) => [
		name,
		registry[name],
		cases[name],
	]);
}

/** Runs a case under its mutant on a profile that states whether the broker caps a topic's bytes, and expects it to fail on the mutant's claim. */
function failsUnderItsMutant({
	capsTopicBytes,
}: {
	readonly capsTopicBytes: boolean;
}) {
	return async (_: string, mutant: Mutant, contractCase: ContractCase) => {
		const failure = await rejectionOf(
			runContractCase(
				{
					name: "mutant",
					deliveryTimeoutMs: 100,
					retryLatenessMs: 0,
					gapCountBound: "exact",
					capsTopicBytes,
					server: () => fakeBrokerServer(mutant.decorator(), mutant.server?.()),
				},
				contractCase,
			),
		);

		expect(failedOn(failure)).toBe(mutant.failsOn);
	};
}

describe("broker contract cases", () => {
	it.each(mutated(mutants, contractCases))(
		"%s fails under its mutant",
		failsUnderItsMutant({ capsTopicBytes: true }),
		CONTRACT_CASE_TIMEOUT_MS,
	);

	describe("when the broker cannot cap a topic's bytes", () => {
		it.each(mutated(refusalMutants, contractCases))(
			"%s fails under its mutant",
			failsUnderItsMutant({ capsTopicBytes: false }),
			CONTRACT_CASE_TIMEOUT_MS,
		);
	});
});
