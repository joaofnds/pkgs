import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { DeletedTopologyControls } from "../src/deleted-topology-scenario";
import { serverBroadcastPositions } from "./server-broadcast-positions";

/** Runs the scenario on a fake server, whose topic deletion takes the subscription's position with it, as a deleted stream takes its groups. */
export function serverDeletedTopologyControls(
	server: FakeServer,
	clock: FakeClock,
): DeletedTopologyControls {
	return {
		clock,
		random: new FakeRandom(),
		topics: { deleted: "orders", kept: "invoices" },
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		broker: (instance) => server.connect(instance),
		deleteTopology: async (topic) => server.deleteTopic(new Topic(topic)),
	};
}
