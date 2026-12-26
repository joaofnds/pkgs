import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";

import { LongOutageControls } from "../src/long-outage-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { ServerConnections } from "./server-connections";
import { serverPendingDeliveries } from "./server-pending-deliveries";

export function serverLongOutageControls(
	server: FakeServer,
	clock: FakeClock,
): LongOutageControls {
	const connections = new ServerConnections(server);
	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: 5_000,
		outageMs: 3_000,
		sampleEveryMs: 1_000,
		settleWithinMs: 2_000,
		broker: connections.broker,
		storedEvents: { has: async () => false },
		pending: serverPendingDeliveries(server),
		positions: serverBroadcastPositions(server),
		heapAfterCollection: () => 0,
		cut: () => connections.drop(),
		restore: () => connections.restore(),
	};
}
