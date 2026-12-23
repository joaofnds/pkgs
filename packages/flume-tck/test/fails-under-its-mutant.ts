import { expect } from "bun:test";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { ContractCase } from "../src/contract-case";
import { runContractCase } from "../src/run-contract-case";
import { failedOn } from "./failed-on";
import { fakeBrokerServer } from "./fake-broker-server";
import { Mutant } from "./mutant";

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
