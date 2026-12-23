import { Broker, SystemClock, SystemRandom } from "@joaofnds/flume";
import { ContractCase } from "./contract-case";
import { ContractFixture } from "./contract-fixture";
import { BrokerProfile } from "./profile";
import { ConditionWait } from "./wait";

export async function runContractCase<B extends Broker>(
	profile: BrokerProfile<B>,
	contractCase: ContractCase,
): Promise<void> {
	const server = await profile.server();
	const fixture = new ContractFixture({
		server,
		wait: new ConditionWait(new SystemClock(), profile.deliveryTimeoutMs),
		random: new SystemRandom(),
		retryLatenessMs: profile.retryLatenessMs,
		gapCountBound: profile.gapCountBound,
		capsTopicBytes: profile.capsTopicBytes,
	});
	const failures: unknown[] = [];

	await contractCase(fixture).catch((failure) => failures.push(failure));
	await fixture.close().catch((failure) => failures.push(failure));
	await server.close().catch((failure) => failures.push(failure));

	if (failures.length === 1) throw failures[0];

	if (failures.length > 1)
		throw new AggregateError(
			failures,
			"the contract case and its cleanup failed",
		);
}
