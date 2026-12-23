import { expect } from "bun:test";
import { rejectionOf } from "@joaofnds/flume-test-support";
import { ContractCase } from "../src/contract-case";
import { runContractCase } from "../src/run-contract-case";
import { failedOn } from "./failed-on";
import { fakeBrokerServer } from "./fake-broker-server";
import { Mutant } from "./mutant";

export async function failsUnderItsMutant(
	_: string,
	mutant: Mutant,
	contractCase: ContractCase,
): Promise<void> {
	const failure = await rejectionOf(
		runContractCase(
			{
				deliveryTimeoutMs: 100,
				retryLatenessMs: 0,
				gapCountBound: "exact",
				server: async () =>
					fakeBrokerServer(mutant.decorator(), mutant.server?.()),
			},
			contractCase,
		),
	);

	expect(failedOn(failure)).toBe(mutant.failsOn);
}
