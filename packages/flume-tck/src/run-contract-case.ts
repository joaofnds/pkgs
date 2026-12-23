import { Broker, SystemClock, SystemRandom } from "@joaofnds/flume";
import { runThenCleanUp } from "@joaofnds/flume-test-support";
import { ContractCase } from "./contract-case";
import { ContractFixture } from "./contract-fixture";
import { BrokerProfile } from "./profile";
import { ConditionWait } from "./wait";

export type ContractTerms<B extends Broker> = Omit<
	BrokerProfile<B>,
	"name" | "capsTopicBytes"
>;

export async function runContractCase<B extends Broker>(
	profile: ContractTerms<B>,
	contractCase: ContractCase,
): Promise<void> {
	const server = await profile.server();
	const clock = new SystemClock();
	const fixture = new ContractFixture({
		server,
		wait: new ConditionWait(clock, profile.deliveryTimeoutMs),
		clock,
		random: new SystemRandom(),
		retryLatenessMs: profile.retryLatenessMs,
		gapCountBound: profile.gapCountBound,
	});

	await runThenCleanUp(
		() => contractCase(fixture),
		[() => fixture.close(), () => server.close()],
	);
}
