import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { FaultUnderLoadControls } from "../src/fault-under-load-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, with `fault` as its fault. */
export function serverFaultUnderLoadControls(
	server: FakeServer,
	clock: FakeClock,
	fault: () => Promise<void>,
): FaultUnderLoadControls {
	return {
		clock,
		random: new FakeRandom(),
		topic: "orders",
		leaseMs: LEASE_MS,
		deliverWithinMs: LEASE_MS + 1_000,
		confirmAgainWithinMs: 1_000,
		broker: (instance) => server.connect(instance),
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		fault,
	};
}
