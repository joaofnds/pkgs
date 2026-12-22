import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { DeletedTopologyControls } from "../src/deleted-topology-scenario";

/** Runs the scenario on a fake server, whose topic deletion takes the subscription's position with it, as a deleted stream takes its groups. */
export function serverDeletedTopologyControls(
	server: FakeServer,
	clock: FakeClock,
): DeletedTopologyControls {
	const topic = "orders";

	return {
		clock,
		random: new FakeRandom(),
		topic,
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		broker: (instance) => server.connect(instance),
		deleteTopology: async () => server.deleteTopic(new Topic(topic)),
	};
}
