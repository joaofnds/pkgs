import { beforeEach, describe, expect, it } from "bun:test";

import { TopologyLostError } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { deletedTopologyScenario } from "../src/deleted-topology-scenario";
import { runOnClock } from "../src/run-on-clock";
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
});
