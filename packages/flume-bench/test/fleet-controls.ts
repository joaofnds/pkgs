import { BrokerFactory } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { FleetControls } from "../src/load-fleet";

export function fleetControls(
	broker: BrokerFactory,
	clock: FakeClock,
): FleetControls {
	return {
		broker,
		clock,
		random: new FakeRandom(),
		topic: "load",
		leaseMs: 5_000,
		drainWithinMs: 30_000,
	};
}
