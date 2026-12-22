import {
	FakeClock,
	FakeDeliveredMessage,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { PausedHolderControls } from "../src/paused-holder-scenario";
import { tappedBroker } from "../src/tapped-broker";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { serverPendingDeliveries } from "./server-pending-deliveries";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, where the pause holds every extension the paused instance asks for until it resumes, so its lease ends as a paused process's does. */
export function serverPausedHolderControls(
	server: FakeServer,
	clock: FakeClock,
): PausedHolderControls {
	const held: FakeDeliveredMessage[] = [];
	const releases: (() => void)[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 2_000,
		storedEvents: { has: async () => false },
		pending: serverPendingDeliveries(server),
		positions: serverBroadcastPositions(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);
			if (role === "other") return broker;

			return tappedBroker(broker, {
				delivered: (_sub, message) => {
					if (message instanceof FakeDeliveredMessage) held.push(message);
					return message;
				},
			});
		},
		pause: async () => {
			for (const message of held) releases.push(message.holdExtensionReplies());
		},
		resume: async () => {
			for (const release of releases.splice(0)) release();
		},
	};
}
