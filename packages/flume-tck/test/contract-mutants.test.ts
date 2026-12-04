import { describe, expect, it } from "bun:test";
import { FakeServer } from "@joaofnds/flume/testing";
import {
	ConditionTimeoutError,
	ContractCaseName,
	ContractViolationError,
	contractCases,
	runContractCase,
} from "../src";
import { mutants } from "./contract-mutants";
import { rejectionOf } from "./rejection-of";

const LEASE_MS = 20;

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
						server: () => {
							const server = new FakeServer(LEASE_MS);
							const decorate = mutant.decorator();
							return {
								broker: (instance) => decorate(server.connect(instance)),
								close: async () => {},
							};
						},
					},
					contractCases[name as ContractCaseName],
				),
			);

			expect(failedOn(failure)).toBe(mutant.failsOn);
		},
	);
});
