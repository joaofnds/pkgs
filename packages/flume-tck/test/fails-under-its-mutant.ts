import { expect } from "bun:test";

import { rejectionOf } from "@joaofnds/flume-test-support";
import { FakeServer } from "@joaofnds/flume/testing";

import { ContractCase } from "../src/contract-case";
import { runContractCase } from "../src/run-contract-case";
import { failedOn } from "./failed-on";
import { fakeBrokerServer } from "./fake-broker-server";
import { Mutant } from "./mutant";
import { onTurningClock } from "./on-turning-clock";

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
					onTurningClock((clock) =>
						fakeBrokerServer({
							clock,
							server: mutant.server?.(clock) ?? new FakeServer({ clock }),
							decorate: mutant.decorator(),
						}),
					),
			},
			contractCase,
		),
	);
	expect(failedOn(failure)).toBe(mutant.failsOn);
}
