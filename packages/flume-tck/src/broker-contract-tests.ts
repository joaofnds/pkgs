import { describe, it } from "bun:test";
import { Broker } from "@joaofnds/flume";
import { ContractCase } from "./contract-case";
import { contractCases } from "./contract-cases";
import { BrokerProfile } from "./profile";
import { runContractCase } from "./run-contract-case";

/** Fits the longest case, a handler held for 20 seconds, with time to set up and tear down. */
export const CONTRACT_CASE_TIMEOUT_MS = 60_000;

export function brokerContractTests<B extends Broker>(
	profile: BrokerProfile<B>,
	cases: Record<string, ContractCase> = contractCases,
): void {
	describe(`${profile.name} broker contract`, () => {
		it.each(Object.entries(cases))(
			"%s",
			(_, contractCase) => runContractCase(profile, contractCase),
			CONTRACT_CASE_TIMEOUT_MS,
		);
	});
}
