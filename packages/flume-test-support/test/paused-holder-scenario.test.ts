import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { pausedHolderScenario } from "../src/paused-holder-scenario";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverPausedHolderControls } from "./server-paused-holder-controls";

describe(pausedHolderScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the delivery taken by the other instance, the paused one fenced, and its acknowledgement once its handler succeeds", async () => {
		const evidence = await runOnClock(
			clock,
			pausedHolderScenario(serverPausedHolderControls(server, clock)),
		);

		expect(evidence).toEqual({
			held: { deliveries: 2, effects: 1, parking: 0 },
			extensions: expect.arrayContaining(["fenced"]),
			acknowledgements: 1,
		});
	});

	describe("when the resume removes the other instance's broadcast position", () => {
		it("rejects with that position", async () => {
			const controls = serverPausedHolderControls(server, clock);
			let liveInstance: string | undefined;

			const run = runOnClock(
				clock,
				pausedHolderScenario({
					...controls,
					resume: async () => {
						await controls.resume();
						const [{ subscription, instanceId }] = server.instancePositions(
							new Topic(controls.topic),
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

	describe("when its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			const controls = serverPausedHolderControls(server, clock);
			let pauses = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					pausedHolderScenario({
						...controls,
						settleWithinMs: controls.leaseMs,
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
