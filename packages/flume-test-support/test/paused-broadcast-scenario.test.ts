import { beforeEach, describe, expect, it } from "bun:test";

import {
	broadcastThresholdMs,
	InstancePosition,
} from "@joaofnds/flume/adapter";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";

import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { pausedBroadcastScenario } from "../src/paused-broadcast-scenario";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { anError } from "./an-error";
import { serverPausedBroadcastControls } from "./server-paused-broadcast-controls";

describe(pausedBroadcastScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the paused instance's position recreated with a gap of unknown size, and each instance taking an event emitted afterwards", async () => {
		const evidence = await runOnClock(
			clock,
			pausedBroadcastScenario(serverPausedBroadcastControls(server, clock)),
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
	});

	describe("when the pause also removes the live instance's position", () => {
		it("rejects with the live instance's position", async () => {
			const controls = serverPausedBroadcastControls(server, clock);
			let live: InstancePosition | undefined;

			const run = runOnClock(
				clock,
				pausedBroadcastScenario({
					...controls,
					pause: async (position) => {
						await controls.pause(position);
						const [other] = server.state.instancePositions(
							position.subscription.topic,
							0,
						);
						live = { ...position, instanceId: other.instanceId };
						server.state.deleteInstancePosition(live);
					},
				}),
			);

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, { position: live }),
			);
		});
	});

	describe("when the pause takes effect and then fails", () => {
		it("resumes the instance once and fails the run with the pause's failure", async () => {
			const controls = serverPausedBroadcastControls(server, clock);
			const failure = new Error("the pause went unanswered");
			let resumes = 0;

			const rejection = await rejectionOf(
				runOnClock(
					clock,
					pausedBroadcastScenario({
						...controls,
						pause: async (position) => {
							await controls.pause(position);
							throw failure;
						},
						resume: async () => {
							resumes += 1;
							await controls.resume();
						},
					}),
				),
			);

			expect([rejection, resumes]).toEqual([failure, 1]);
		});
	});

	describe("when its removal bound is shorter than the broadcast threshold", () => {
		it("refuses to run", async () => {
			const controls = serverPausedBroadcastControls(server, clock);
			let pauses = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					pausedBroadcastScenario({
						...controls,
						removedWithinMs: broadcastThresholdMs(controls.leaseMs) - 1,
						pause: async () => {
							pauses += 1;
						},
					}),
				),
			);

			expect([refusal, pauses]).toEqual([expect.any(RangeError), 0]);
		});
	});
});
