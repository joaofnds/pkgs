import { runThenCleanUp } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

import { ContractCase } from "./contract-case";
import { ContractFixture } from "./contract-fixture";
import { BrokerProfile } from "./profile";

export type ContractTerms<B extends Broker> = Omit<
	BrokerProfile<B>,
	"name" | "capsTopicBytes"
>;

export async function runContractCase<B extends Broker>(
	profile: ContractTerms<B>,
	contractCase: ContractCase,
): Promise<void> {
	const server = await profile.server();
	const fixture = new ContractFixture({
		server,
		deliveryTimeoutMs: profile.deliveryTimeoutMs,
		retryLatenessMs: profile.retryLatenessMs,
		gapCountBound: profile.gapCountBound,
	});

	await runThenCleanUp(
		() => contractCase(fixture),
		[() => fixture.close(), () => server.close()],
	);
}
