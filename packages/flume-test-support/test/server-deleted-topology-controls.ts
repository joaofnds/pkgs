import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";

import { DeletedTopologyControls } from "../src/deleted-topology-scenario";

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
		deleteTopology: async () => server.state.deleteTopic(new Topic(topic)),
	};
}
