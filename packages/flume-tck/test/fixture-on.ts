import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ContractFixture } from "../src/contract-fixture";
import { ConditionWait } from "../src/wait";
import { fakeBrokerServer } from "./fake-broker-server";
import { SetUp } from "./set-up";

const DELIVERY_TIMEOUT_MS = 1_000;

/** Sets up each broker the fixture connects with the next of `setUps`, in the order it connects them. */
export function fixtureOn(
	clock: FakeClock,
	...setUps: SetUp[]
): ContractFixture {
	let connected = 0;

	return new ContractFixture({
		server: fakeBrokerServer(
			(healthy) => {
				const broker = setUps[connected](healthy);
				connected += 1;
				return broker;
			},
			new FakeServer({ clock: new SystemClock() }),
		),
		wait: new ConditionWait(clock, DELIVERY_TIMEOUT_MS),
		random: new SystemRandom(),
		retryLatenessMs: 0,
		gapCountBound: "exact",
		capsTopicBytes: true,
	});
}
