import { broadcastThresholdMs } from "@joaofnds/flume/adapter";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";

import { PausedBroadcastControls } from "../src/paused-broadcast-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;

export function serverPausedBroadcastControls(
	server: FakeServer,
	clock: FakeClock,
): PausedBroadcastControls {
	const paused: FakeBroker[] = [];
	const restores: (() => void)[] = [];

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
			for (const broker of paused) restores.push(broker.dropConnection());

			server.state.deleteInstancePosition(position);
		},
		resume: async () => {
			for (const restore of restores.splice(0)) restore();
		},
	};
}
