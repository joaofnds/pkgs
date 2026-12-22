import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { LongOutageControls } from "../src/long-outage-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { serverPendingDeliveries } from "./server-pending-deliveries";

/** Runs the scenario on a fake server through an outage of three sample periods, where the cut drops every connection. */
export function serverLongOutageControls(
	server: FakeServer,
	clock: FakeClock,
): LongOutageControls {
	const connected: FakeBroker[] = [];
	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: 5_000,
		outageMs: 3_000,
		sampleEveryMs: 1_000,
		settleWithinMs: 2_000,
		broker: (instance) => {
			const broker = server.connect(instance);
			connected.push(broker);
			return broker;
		},
		storedEvents: { has: async () => false },
		pending: serverPendingDeliveries(server),
		positions: serverBroadcastPositions(server),
		heapAfterCollection: () => 0,
		cut: () => {
			for (const broker of connected) broker.dropConnection();
		},
		restore: () => {
			for (const broker of connected) broker.restoreConnection();
		},
	};
}
