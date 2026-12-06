import { describe, expect, it } from "bun:test";
import {
	byteLimitRefusalCases,
	CONTRACT_CASE_TIMEOUT_MS,
	ConditionTimeoutError,
	ContractViolationError,
	contractCases,
	runContractCase,
} from "../src";
import { ContractCase } from "../src/contract-case";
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

describe("broker contract cases", () => {
	it.each([
		...mutated(mutants, contractCases),
		...mutated(refusalMutants, byteLimitRefusalCases),
	])(
		"%s fails under its mutant",
		async (_, mutant, contractCase) => {
			const failure = await rejectionOf(
				runContractCase(
					{
						name: "mutant",
						deliveryTimeoutMs: 100,
						retryLatenessMs: 0,
						gapCountBound: "exact",
						server: () =>
							fakeBrokerServer(mutant.decorator(), mutant.server?.()),
					},
					contractCase,
				),
			);

			expect(failedOn(failure)).toBe(mutant.failsOn);
		},
		CONTRACT_CASE_TIMEOUT_MS,
	);
});
