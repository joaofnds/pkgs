import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";

import { PausedHolderControls } from "../src/paused-holder-scenario";
import { serverPendingDeliveries } from "./server-pending-deliveries";

const LEASE_MS = 5_000;

export function serverPausedHolderControls(
	server: FakeServer,
	clock: FakeClock,
): PausedHolderControls {
	const paused: FakeBroker[] = [];
	const releases: (() => void)[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 2_000,
		storedEvents: { has: async () => false },
		pending: serverPendingDeliveries(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);

			if (role === "paused") paused.push(broker);

			return broker;
		},
		pause: async () => {
			for (const message of paused.flatMap(({ deliveries }) => deliveries)) {
				releases.push(message.holdExtensions());
			}
		},
		resume: async () => {
			for (const release of releases.splice(0)) release();
		},
	};
}
