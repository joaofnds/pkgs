import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { DeliveryEvidenceControls } from "../src/delivery-evidence-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { serverPendingDeliveries } from "./server-pending-deliveries";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, where the cut drops every connection the first instance opened. */
export function serverDeliveryEvidenceControls(
	server: FakeServer,
	clock: FakeClock,
): Omit<DeliveryEvidenceControls, "interruptBeforeAck"> {
	const initial: FakeBroker[] = [];

	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 1_000,
		storedEvents: { has: async () => false },
		pending: serverPendingDeliveries(server),
		positions: serverBroadcastPositions(server),
		broker: (phase) => (instance) => {
			const broker = server.connect(instance);
			if (phase === "initial") initial.push(broker);
			return broker;
		},
		cut: async () => {
			for (const broker of initial) broker.dropConnection();
		},
	};
}
