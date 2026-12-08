import { describe, expect, it } from "bun:test";
import { SystemClock, Topic, TopologyLostError } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import {
	DeletedTopologyControls,
	deletedTopologyScenario,
} from "../src/deleted-topology-scenario";

/** Runs the scenario on a fake server, whose topic deletion takes the subscription's position with it, as a deleted stream takes its groups. */
function controlsOn(server: FakeServer): DeletedTopologyControls {
	return {
		topic: "orders",
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		broker: (instance) => server.connect(instance),
		deleteTopology: async (topic) => server.deleteTopic(new Topic(topic)),
	};
}

describe(deletedTopologyScenario, () => {
	it("reports the subscription ended as lost with a gap of unknown size", async () => {
		const evidence = await deletedTopologyScenario(
			controlsOn(new FakeServer({ clock: new SystemClock() })),
		);

		expect(evidence).toEqual({
			state: {
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			},
			unknownGaps: 1,
			before: { deliveries: 1, effects: 1, parking: 0 },
		});
	}, 20_000);
});
