import { broadcastThresholdMs } from "@joaofnds/flume";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { PausedBroadcastControls } from "../src/paused-broadcast-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, where the pause drops every connection the paused instance opened and deletes its position at once, standing in for a removal past the threshold. */
export function serverPausedBroadcastControls(
	server: FakeServer,
	clock: FakeClock,
): PausedBroadcastControls {
	const paused: FakeBroker[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: LEASE_MS,
		removedWithinMs: broadcastThresholdMs(LEASE_MS),
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);
			if (role === "paused") paused.push(broker);
			return broker;
		},
		pause: async (position) => {
			for (const broker of paused) broker.dropConnection();
			server.deleteInstancePosition(position);
		},
		resume: async () => {
			for (const broker of paused) broker.restoreConnection();
		},
	};
}
