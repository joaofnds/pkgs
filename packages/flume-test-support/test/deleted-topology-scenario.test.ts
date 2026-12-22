import { beforeEach, describe, expect, it } from "bun:test";
import { Topic, TopologyLostError } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { deletedTopologyScenario } from "../src/deleted-topology-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverDeletedTopologyControls } from "./server-deleted-topology-controls";

describe(deletedTopologyScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the subscription ended as lost with a gap of unknown size", async () => {
		const evidence = await runOnClock(
			clock,
			deletedTopologyScenario(serverDeletedTopologyControls(server, clock)),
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
	});

	describe("when the deletion also removes the kept topic's broadcast position", () => {
		it("rejects with that position", async () => {
			const controls = serverDeletedTopologyControls(server, clock);
			let liveInstance: string | undefined;

			const run = runOnClock(
				clock,
				deletedTopologyScenario({
					...controls,
					deleteTopology: async (topic) => {
						await controls.deleteTopology(topic);
						const [{ subscription, instanceId }] = server.instancePositions(
							new Topic(controls.topics.kept),
							0,
						);
						liveInstance = instanceId;
						server.deleteInstancePosition({ subscription, instanceId });
					},
				}),
			);

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({ instanceId: liveInstance }),
				}),
			);
		});
	});
});
