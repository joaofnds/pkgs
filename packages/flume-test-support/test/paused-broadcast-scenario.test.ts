import { describe, expect, it } from "bun:test";
import {
	broadcastThresholdMs,
	InstancePosition,
	SystemClock,
} from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import {
	PausedBroadcastControls,
	pausedBroadcastScenario,
} from "../src/paused-broadcast-scenario";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;

/** Runs the scenario on a fake server, where the pause drops every connection the paused instance opened and deletes its position at once, standing in for a removal past the threshold. */
function controlsOn(server: FakeServer): PausedBroadcastControls {
	const paused: FakeBroker[] = [];

	return {
		topic: "orders",
		leaseMs: LEASE_MS,
		removedWithinMs: broadcastThresholdMs(LEASE_MS),
		settleWithinMs: 5_000,
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);
			if (role === "paused") paused.push(broker);
			return broker;
		},
		pause: async (position) => {
			for (const broker of paused) broker.dropConnection();
			server.deleteInstancePosition(position);
		},
		resume: async () => {
			for (const broker of paused) broker.restoreConnection();
		},
	};
}

describe(pausedBroadcastScenario, () => {
	it("reports the paused instance's position recreated with a gap of unknown size, and each instance taking an event emitted afterwards", async () => {
		const evidence = await pausedBroadcastScenario(
			controlsOn(new FakeServer({ clock: new SystemClock() })),
		);

		expect(evidence).toEqual({
			unknownGaps: 1,
			before: {
				paused: { deliveries: 1, effects: 1, parking: 0 },
				other: { deliveries: 1, effects: 1, parking: 0 },
			},
			after: {
				paused: { deliveries: 1, effects: 1, parking: 0 },
				other: { deliveries: 1, effects: 1, parking: 0 },
			},
		});
	}, 20_000);

	describe("when the pause also removes the live instance's position", () => {
		it("rejects with the live instance's position", async () => {
			const server = new FakeServer({ clock: new SystemClock() });
			const controls = controlsOn(server);
			let live: InstancePosition | undefined;

			const run = pausedBroadcastScenario({
				...controls,
				pause: async (position) => {
					await controls.pause(position);
					const [other] = server.instancePositions(
						position.subscription.topic,
						0,
					);
					live = { ...position, instanceId: other.instanceId };
					server.deleteInstancePosition(live);
				},
			});

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, { position: live }),
			);
		}, 20_000);
	});

	describe("when its removal bound is shorter than the broadcast threshold", () => {
		it("refuses to run", async () => {
			let pauses = 0;

			const refusal = await rejectionOf(
				pausedBroadcastScenario({
					...controlsOn(new FakeServer()),
					removedWithinMs: broadcastThresholdMs(LEASE_MS) - 1,
					pause: async () => {
						pauses += 1;
					},
				}),
			);

			expect([refusal, pauses]).toEqual([expect.any(RangeError), 0]);
		});
	});
});
