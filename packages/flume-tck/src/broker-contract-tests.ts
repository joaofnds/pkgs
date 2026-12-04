import { describe, it } from "bun:test";
import { Broker } from "@joaofnds/flume";
import { contractCases } from "./contract-cases";
import { BrokerProfile } from "./profile";
import { runContractCase } from "./run-contract-case";

export function brokerContractTests<B extends Broker>(
	profile: BrokerProfile<B>,
): void {
	describe(`${profile.name} broker contract`, () => {
		it.each(Object.entries(contractCases))("%s", (_, contractCase) =>
			runContractCase(profile, contractCase),
		);
	});
}
