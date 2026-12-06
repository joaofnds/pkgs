import { describe, expect, it } from "bun:test";
import {
	CONTRACT_CASE_TIMEOUT_MS,
	ConditionTimeoutError,
	ContractCaseName,
	ContractViolationError,
	contractCases,
	runContractCase,
} from "../src";
import { mutants } from "./contract-mutants";
import { fakeBrokerServer } from "./fake-broker-server";
import { rejectionOf } from "./rejection-of";

function failedOn(failure: unknown): unknown {
	if (failure instanceof ConditionTimeoutError) return failure.condition;
	if (failure instanceof ContractViolationError) return failure.claim;

	return failure;
}

describe("broker contract cases", () => {
	it.each(Object.entries(mutants))(
		"%s fails under its mutant",
		async (name, mutant) => {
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
					contractCases[name as ContractCaseName],
				),
			);

			expect(failedOn(failure)).toBe(mutant.failsOn);
		},
		CONTRACT_CASE_TIMEOUT_MS,
	);
});
