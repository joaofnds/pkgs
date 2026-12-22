import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { deliveryEvidenceScenario } from "../src/delivery-evidence-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { removeOnceCreated } from "./remove-once-created";
import { runOnClock } from "./run-on-clock";
import { serverDeliveryEvidenceControls } from "./server-delivery-evidence-controls";

describe(deliveryEvidenceScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	describe("when the broker is cut once every event is settled", () => {
		it("reports one effect for the normal event and one parked record for the poisoned one", async () => {
			const evidence = await runOnClock(
				clock,
				deliveryEvidenceScenario({
					...serverDeliveryEvidenceControls(server, clock),
					interruptBeforeAck: false,
				}),
			);

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: { deliveries: 0, effects: 0, parking: 0 },
			});
		});
	});

	describe("when the broker is cut while a handler runs, before its event is acknowledged", () => {
		it("reports that event delivered again and taking effect once", async () => {
			const evidence = await runOnClock(
				clock,
				deliveryEvidenceScenario({
					...serverDeliveryEvidenceControls(server, clock),
					interruptBeforeAck: true,
				}),
			);

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: { deliveries: 2, effects: 1, parking: 0 },
			});
		});
	});

	describe("when the restarted instance's broadcast position is removed", () => {
		it("rejects with that position", async () => {
			const controls = serverDeliveryEvidenceControls(server, clock);
			let restarted: string | undefined;
			let removal: Promise<void> | undefined;

			const run = runOnClock(
				clock,
				deliveryEvidenceScenario({
					...controls,
					interruptBeforeAck: false,
					broker: (phase) => (instance) => {
						if (phase === "restart") {
							restarted = instance.id;
							removal = removeOnceCreated(server, clock, {
								topic: new Topic(controls.topic),
								instanceId: instance.id,
							});
						}
						return controls.broker(phase)(instance);
					},
				}),
			);

			expect(await rejectionOf(run)).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({ instanceId: restarted }),
				}),
			);
			await removal;
		});
	});

	describe("when it interrupts a handler and its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			const controls = serverDeliveryEvidenceControls(server, clock);
			let cuts = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					deliveryEvidenceScenario({
						...controls,
						interruptBeforeAck: true,
						settleWithinMs: controls.leaseMs,
						cut: async () => {
							cuts += 1;
						},
					}),
				),
			);

			expect([refusal, cuts]).toEqual([expect.any(RangeError), 0]);
		});
	});
});
