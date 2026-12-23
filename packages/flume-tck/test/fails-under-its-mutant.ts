import { expect } from "bun:test";
import { ContractCase } from "../src/contract-case";
import { runContractCase } from "../src/run-contract-case";
import { Mutant } from "./contract-mutants";
import { failedOn } from "./failed-on";
import { fakeBrokerServer } from "./fake-broker-server";
import { rejectionOf } from "./rejection-of";

export function failsUnderItsMutant({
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
					server: async () =>
						fakeBrokerServer(mutant.decorator(), mutant.server?.()),
				},
				contractCase,
			),
		);

		expect(failedOn(failure)).toBe(mutant.failsOn);
	};
}
