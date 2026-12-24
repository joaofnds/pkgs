import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { longOutageScenario } from "../src/long-outage-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostEventsError } from "../src/lost-events-error";
import { rejectionOf } from "../src/rejection-of";
import { runOnClock } from "../src/run-on-clock";
import { acknowledgingAfter } from "./acknowledging-after";
import { acknowledgingOnceRedelivered } from "./acknowledging-once-redelivered";
import { anError } from "./an-error";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { repeatingDeliveries } from "./repeating-deliveries";
import { serverLongOutageControls } from "./server-long-outage-controls";
import { SettledRepeat } from "./settled-repeat";
import { withholdingDeliveries } from "./withholding-deliveries";
import { withholdingDeliveriesAfter } from "./withholding-deliveries-after";

const PUBLISH_WINDOW = 1_024;
const SLOTS = 4;
const FIRST_INSTANCE_ID = "0001020304050607";
const SECOND_ID = "2";

describe(longOutageScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports what the heap kept for each emit refused between the second sample and the last", async () => {
		const controls = serverLongOutageControls(server, clock);
		const samples = [0, 1_000, 5_000, 1_000 + 2 * PUBLISH_WINDOW * 7];

		const { keptPerRefusedEmitBytes } = await runOnClock(
			clock,
			longOutageScenario({
				...controls,
				outageMs: samples.length * controls.sampleEveryMs,
				heapAfterCollection: () => samples.shift() ?? Number.NaN,
			}),
		);

		expect(keptPerRefusedEmitBytes).toBe(7);
	});

	it("emits a publish window each second of the outage and has every emit refused as disconnected", async () => {
		const { outageOutcomes } = await runOnClock(
			clock,
			longOutageScenario(serverLongOutageControls(server, clock)),
		);

		expect(outageOutcomes).toEqual({ disconnected: 3 * PUBLISH_WINDOW });
	});

	it("holds every slot through the outage", async () => {
		const { heldSlots } = await runOnClock(
			clock,
			longOutageScenario(serverLongOutageControls(server, clock)),
		);

		expect(heldSlots).toBe(SLOTS);
	});

	it("lets the broker deliver again what its handlers hold past the lease", async () => {
		const controls = serverLongOutageControls(server, clock);
		const firstRedelivered = Promise.withResolvers<string>();

		await runOnClock(
			clock,
			longOutageScenario({
				...controls,
				outageMs: controls.leaseMs + controls.sampleEveryMs,
				broker: acknowledgingOnceRedelivered(controls.broker, {
					subscription: "receipt",
					messageId: SECOND_ID,
					redelivered: firstRedelivered,
				}),
			}),
		);

		expect(await firstRedelivered.promise).toBe(SECOND_ID);
	});

	describe("when the run fails during the outage", () => {
		it("gives the broker back", async () => {
			const controls = serverLongOutageControls(server, clock);
			const unread = new Error("the heap cannot be read");
			const calls: string[] = [];

			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						cut: () => {
							calls.push("cut");
							controls.cut();
						},
						restore: () => {
							calls.push("restore");
							controls.restore();
						},
						heapAfterCollection: () => {
							throw unread;
						},
					}),
				),
			);

			expect({ failure, calls }).toEqual({
				failure: unread,
				calls: ["cut", "restore"],
			});
		});
	});

	describe("when the outage is shorter than three sample periods", () => {
		it("refuses to run", async () => {
			const controls = serverLongOutageControls(server, clock);

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						outageMs: 2 * controls.sampleEveryMs,
					}),
				),
			);

			expect(refusal).toEqual(expect.any(RangeError));
		});
	});

	describe("when the sample period is not a whole number of seconds", () => {
		it("refuses to run", async () => {
			const controls = serverLongOutageControls(server, clock);

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						sampleEveryMs: 1_500,
						outageMs: 6_000,
					}),
				),
			);

			expect(refusal).toEqual(expect.any(RangeError));
		});
	});

	describe("when the outage is not a whole number of sample periods", () => {
		it("refuses to run", async () => {
			const controls = serverLongOutageControls(server, clock);

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						outageMs: 3.5 * controls.sampleEveryMs,
					}),
				),
			);

			expect(refusal).toEqual(expect.any(RangeError));
		});
	});

	describe("when the broker returns confirming acknowledgements it does not take", () => {
		it.each(["receipt", "cache"])(
			"fails the run, since the %s subscription's deliveries stay pending",
			async (subscription) => {
				const controls = serverLongOutageControls(server, clock);
				let returned = false;

				const failure = await rejectionOf(
					runOnClock(
						clock,
						longOutageScenario({
							...controls,
							broker: droppingAcknowledgements(
								controls.broker,
								({ name }) => returned && name === subscription,
							),
							restore: () => {
								returned = true;
								controls.restore();
							},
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
		it("cuts the broker once it holds nothing of the broadcast subscription's pending", async () => {
			const controls = serverLongOutageControls(server, clock);
			let pendingAtCut: Promise<number> | undefined;

			await runOnClock(
				clock,
				longOutageScenario({
					...controls,
					broker: acknowledgingAfter(500, controls.broker, clock),
					cut: () => {
						pendingAtCut = controls.pending.count({
							topic: controls.topic,
							namespace: "long-outage",
							subscription: "cache",
							instanceId: FIRST_INSTANCE_ID,
						});
						controls.cut();
					},
				}),
			);

			expect(await pendingAtCut).toBe(0);
		});
	});

	describe("when the broadcast subscription is delivered only the first events before the outage", () => {
		it("fails the run before it cuts the broker", async () => {
			const controls = serverLongOutageControls(server, clock);
			let cuts = 0;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						broker: withholdingDeliveriesAfter(controls.broker, {
							subscription: "cache",
							deliveries: SLOTS,
						}),
						pending: { count: async () => 0 },
						cut: () => {
							cuts += 1;
							controls.cut();
						},
					}),
				),
			);

			expect([failure, cuts]).toEqual([
				anError(ConditionUnmetError, {
					condition:
						"the broadcast subscription takes every event to its effect",
				}),
				0,
			]);
		});
	});

	describe("when a subscription is delivered nothing once the broker returns", () => {
		it("fails the run with the events that waited at the broker and the one emitted since", async () => {
			const controls = serverLongOutageControls(server, clock);
			let returned = false;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						broker: withholdingDeliveries(
							controls.broker,
							({ name }) => returned && name === "receipt",
						),
						restore: () => {
							returned = true;
							controls.restore();
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[
							'"receipt" on "orders" in "long-outage"',
							["waiting-0", "waiting-1", "waiting-2", "waiting-3", "after"],
						],
					]),
				}),
			);
		});
	});

	describe("when an event settled before the outage comes again as the broker returns", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverLongOutageControls(server, clock);
			const settled = new SettledRepeat(server);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						broker: settled.watching(controls.broker, "cache"),
						restore: () => {
							controls.restore();
							void settled.repeat();
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, {
					problem: "repeated-delivery",
					destination: expect.objectContaining({ subscription: "cache" }),
					key: "held-0",
				}),
			);
		});
	});

	describe("when an event settled after the outage comes again", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverLongOutageControls(server, clock);
			let returned = false;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						broker: repeatingDeliveries(controls.broker, () => returned),
						restore: () => {
							returned = true;
							controls.restore();
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, {
					problem: "repeated-delivery",
					destination: expect.objectContaining({ subscription: "cache" }),
					key: "after",
				}),
			);
		});
	});

	describe("when the broker no longer holds the live instance's broadcast position", () => {
		it("fails the run with that position", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...serverLongOutageControls(server, clock),
						positions: { has: async () => false },
					}),
				),
			);

			expect(failure).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({
						instanceId: FIRST_INSTANCE_ID,
						subscription: expect.objectContaining({ name: "cache" }),
					}),
				}),
			);
		});
	});
});
