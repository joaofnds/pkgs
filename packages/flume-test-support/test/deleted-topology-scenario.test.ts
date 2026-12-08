import { describe, expect, it } from "bun:test";
import { SystemClock, Topic, TopologyLostError } from "@joaofnds/flume";
import { FakeServer } from "@joaofnds/flume/testing";
import {
	DeletedTopologyControls,
	deletedTopologyScenario,
} from "../src/deleted-topology-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const KEPT = "invoices";

/** Runs the scenario on a fake server, whose topic deletion takes the subscription's position with it, as a deleted stream takes its groups. */
function controlsOn(server: FakeServer): DeletedTopologyControls {
	return {
		topics: { deleted: "orders", kept: KEPT },
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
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

	describe("when the deletion also removes the kept topic's broadcast position", () => {
		it("rejects with that position", async () => {
			const server = new FakeServer({ clock: new SystemClock() });
			const controls = controlsOn(server);
			let liveInstance: string | undefined;

			const run = deletedTopologyScenario({
				...controls,
				deleteTopology: async (topic) => {
					await controls.deleteTopology(topic);
					const [{ subscription, instanceId }] = server.instancePositions(
						new Topic(KEPT),
						0,
					);
					liveInstance = instanceId;
					server.deleteInstancePosition({ subscription, instanceId });
				},
			});

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({ instanceId: liveInstance }),
				}),
			);
		}, 20_000);
	});
});
