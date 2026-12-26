import { runOnClock } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

import { BrokerServer } from "../src";

const STARTED_AT = new Date("2026-01-01T00:00:00Z");

export function onTurningClock(
	open: (clock: FakeClock) => BrokerServer,
): BrokerServer {
	const clock = new FakeClock(STARTED_AT);
	const server = open(clock);
	const closed = Promise.withResolvers<void>();
	const turning = runOnClock(clock, closed.promise);

	return {
		...server,
		close: async () => {
			await server.close();
			closed.resolve();
			await turning;
		},
	};
}
