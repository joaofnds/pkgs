import { describe, expect, it } from "bun:test";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import {
	ConditionTimeoutError,
	ContractCaseName,
	contractCases,
	runContractCase,
} from "../src";
import { ASSERTION, mutants } from "./contract-mutants";
import { rejectionOf } from "./rejection-of";

const LEASE_MS = 20;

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
						server: () => {
							const server = new FakeServer(LEASE_MS);
							const decorate = mutant.decorator();
							return {
								broker: () => decorate(new FakeBroker(server)),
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
