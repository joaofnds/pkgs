import { BrokerFactory } from "@joaofnds/flume";
import { FakeClock, FakeRandom } from "@joaofnds/flume/testing";

import { SpeedControls } from "../src/speed";

export function speedControls(
	broker: BrokerFactory,
	clock: FakeClock,
): SpeedControls {
	return {
		broker,
		clock,
		random: new FakeRandom(),
		topic: "speed",
		events: 2_000,
		withinMs: 30_000,
	};
}
