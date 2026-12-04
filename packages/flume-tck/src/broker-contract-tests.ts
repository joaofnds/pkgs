import { describe, it } from "bun:test";
import { Broker } from "@joaofnds/flume";
import { ContractCase } from "./contract-case";
import { contractCases } from "./contract-cases";
import { BrokerProfile } from "./profile";
import { runContractCase } from "./run-contract-case";

export function brokerContractTests<B extends Broker>(
	profile: BrokerProfile<B>,
	cases: Record<string, ContractCase> = contractCases,
): void {
	describe(`${profile.name} broker contract`, () => {
		it.each(Object.entries(cases))("%s", (_, contractCase) =>
			runContractCase(profile, contractCase),
		);
	});
}
