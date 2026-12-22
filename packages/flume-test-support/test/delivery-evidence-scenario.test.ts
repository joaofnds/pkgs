import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import {
	DeliveryEvidencePhase,
	deliveryEvidenceScenario,
} from "../src/delivery-evidence-scenario";
import { elapsed } from "../src/elapsed";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";
import { anError } from "./an-error";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { rejectionOf } from "./rejection-of";
import { removeOnceCreated } from "./remove-once-created";
import { repeatingDeliveries } from "./repeating-deliveries";
import { runOnClock } from "./run-on-clock";
import { serverDeliveryEvidenceControls } from "./server-delivery-evidence-controls";
import { SettledRepeat } from "./settled-repeat";

/** Longer than the run takes to see the event's effect and the other event parked. */
const ACKNOWLEDGED_AFTER_MS = 500;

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

	describe("when the broker confirms acknowledgements it does not take", () => {
		it.each<DeliveryEvidencePhase>(["initial", "restart"])(
			"fails the run, since the %s instance's deliveries stay pending",
			async (dropped) => {
				const controls = serverDeliveryEvidenceControls(server, clock);

				const failure = await rejectionOf(
					runOnClock(
						clock,
						deliveryEvidenceScenario({
							...controls,
							interruptBeforeAck: true,
							broker: (phase) =>
								droppingAcknowledgements(
									controls.broker(phase),
									({ name }) => phase === dropped && name === "receipt",
								),
						}),
					),
				);

				expect(failure).toEqual(
					anError(ConditionUnmetError, {
						condition: "the broker holds no delivery pending",
					}),
				);
			},
		);
	});

	describe("when the broker takes an acknowledgement only some time after its event took effect", () => {
		it("cuts the broker once it holds no event pending", async () => {
			const controls = serverDeliveryEvidenceControls(server, clock);
			let pendingAtCut = Number.NaN;

			await runOnClock(
				clock,
				deliveryEvidenceScenario({
					...controls,
					interruptBeforeAck: false,
					broker: (phase) => (instance) =>
						tappedBroker(controls.broker(phase)(instance), {
							delivered: (_sub, message) =>
								overridingSettlements(message, {
									ack: async () => {
										await elapsed(ACKNOWLEDGED_AFTER_MS, clock);
										await message.ack();
									},
								}),
						}),
					cut: async () => {
						pendingAtCut = await controls.pending.count({
							topic: controls.topic,
							namespace: "delivery-evidence",
							subscription: "receipt",
						});
						await controls.cut();
					},
				}),
			);

			expect(pendingAtCut).toBe(0);
		});
	});

	describe("when an event settled before the cut comes again as it lands", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverDeliveryEvidenceControls(server, clock);
			const settled = new SettledRepeat(server);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					deliveryEvidenceScenario({
						...controls,
						interruptBeforeAck: false,
						broker: (phase) =>
							settled.watching(controls.broker(phase), "receipt"),
						cut: async () => {
							await settled.repeat();
							await controls.cut();
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when an event settled after the cut comes again", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverDeliveryEvidenceControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					deliveryEvidenceScenario({
						...controls,
						interruptBeforeAck: true,
						broker: (phase) =>
							repeatingDeliveries(
								controls.broker(phase),
								() => phase === "restart",
							),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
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
