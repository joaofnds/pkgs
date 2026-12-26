import { describe, it } from "bun:test";

import { Broker } from "@joaofnds/flume/adapter";

import { CaseGroups, casesFor } from "./contract-cases";
import { BrokerProfile } from "./profile";
import { runContractCase } from "./run-contract-case";

export const CONTRACT_CASE_TIMEOUT_MS = 120_000;

export function brokerContractTests<B extends Broker>(
	profile: BrokerProfile<B>,
): void {
	contractCaseTests(profile, casesFor(profile));
}

export function contractCaseTests<B extends Broker>(
	profile: BrokerProfile<B>,
	groups: CaseGroups,
): void {
	describe(`${profile.name} broker contract`, () => {
		describe.each(Object.entries(groups))("%s", (_, cases) => {
			it.concurrent.each(Object.entries(cases))(
				"%s",
				(_name, contractCase) => runContractCase(profile, contractCase),
				CONTRACT_CASE_TIMEOUT_MS,
			);
		});
	});
}
