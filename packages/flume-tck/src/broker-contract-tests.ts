import { describe, it } from "bun:test";
import { Broker } from "@joaofnds/flume";
import { ContractCase } from "./contract-case";
import { contractCases } from "./contract-cases";
import { BrokerProfile } from "./profile";
import { runContractCase } from "./run-contract-case";

/** Fits the longest case, which waits out the shortest retention age and two sweeps after it, with time to set up and tear down. */
export const CONTRACT_CASE_TIMEOUT_MS = 120_000;

/** Runs every contract case on the profile's broker, all at the same time since most only wait, so each broker runs the same cases and differs only where its profile says. */
export function brokerContractTests<B extends Broker>(
	profile: BrokerProfile<B>,
): void {
	contractCaseTests(profile, contractCases);
}

export function contractCaseTests<B extends Broker>(
	profile: BrokerProfile<B>,
	cases: Record<string, ContractCase>,
): void {
	describe(`${profile.name} broker contract`, () => {
		it.concurrent.each(Object.entries(cases))(
			"%s",
			(_, contractCase) => runContractCase(profile, contractCase),
			CONTRACT_CASE_TIMEOUT_MS,
		);
	});
}
