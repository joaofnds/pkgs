import { describe, expect, it } from "bun:test";
import { FakeBroker } from "@joaofnds/flume/testing";
import {
	ConditionTimeoutError,
	ContractCaseName,
	contractCases,
	runContractCase,
} from "../src";
import { ASSERTION, mutants } from "./contract-mutants";
import { rejectionOf } from "./rejection-of";

function failedOn(failure: unknown): unknown {
	if (failure instanceof ConditionTimeoutError) return failure.condition;
	if (failure instanceof Error && failure.constructor === Error)
		return ASSERTION;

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
						connect: async () => mutant.broker(new FakeBroker()),
						disconnect: async () => {},
					},
					contractCases[name as ContractCaseName],
				),
			);

			expect(failedOn(failure)).toBe(mutant.failsOn);
		},
	);
});
