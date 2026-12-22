import { beforeEach, describe, expect, it } from "bun:test";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { longOutageScenario } from "../src/long-outage-scenario";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";
import { anError } from "./an-error";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { rejectionOf } from "./rejection-of";
import { repeatingDeliveries } from "./repeating-deliveries";
import { runOnClock } from "./run-on-clock";
import { serverLongOutageControls } from "./server-long-outage-controls";
import { SettledRepeat } from "./settled-repeat";

const PUBLISH_WINDOW = 64;
/** The ids the server gives the first two events it stores. */
const FIRST_ID = "1";
const SECOND_ID = "2";

describe(longOutageScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("samples the heap after a collection once per sample period of the outage", async () => {
		const controls = serverLongOutageControls(server, clock);
		let samples = 0;

		const { heapSamples } = await runOnClock(
			clock,
			longOutageScenario({
				...controls,
				outageMs: 3 * controls.sampleEveryMs,
				heapAfterCollection: () => {
					samples += 1;
					return samples;
				},
			}),
		);

		expect(heapSamples).toEqual([1, 2, 3]);
	});

	it("emits a publish window each second of the outage and has every emit refused as disconnected", async () => {
		const { outageOutcomes } = await runOnClock(
			clock,
			longOutageScenario(serverLongOutageControls(server, clock)),
		);

		expect(outageOutcomes).toEqual({ disconnected: 2 * PUBLISH_WINDOW });
	});

	it("holds every slot through the outage with an emit confirmed before it", async () => {
		const { confirmedBeforeOutage, heldSlots } = await runOnClock(
			clock,
			longOutageScenario(serverLongOutageControls(server, clock)),
		);

		expect({ confirmedBeforeOutage, heldSlots }).toEqual({
			confirmedBeforeOutage: 4,
			heldSlots: 4,
		});
	});

	it("lets the broker deliver again what its handlers hold past the lease", async () => {
		const controls = serverLongOutageControls(server, clock);
		const firstRedelivered = Promise.withResolvers<string>();

		await runOnClock(
			clock,
			longOutageScenario({
				...controls,
				outageMs: controls.leaseMs + controls.sampleEveryMs,
				broker: (instance) =>
					tappedBroker(controls.broker(instance), {
						delivered: (sub, message) => {
							if (sub.name !== "receipt") return message;
							if (message.deliveryCount > 1)
								firstRedelivered.resolve(message.id);
							if (message.id === FIRST_ID) return message;

							return overridingSettlements(message, {
								ack: async () => {
									await firstRedelivered.promise;
									await message.ack();
								},
							});
						},
					}),
			}),
		);

		expect(await firstRedelivered.promise).toBe(SECOND_ID);
	});

	describe("when the outage is shorter than two sample periods", () => {
		it("refuses to run", async () => {
			const controls = serverLongOutageControls(server, clock);

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						outageMs: controls.sampleEveryMs,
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
						outageMs: 2.5 * controls.sampleEveryMs,
					}),
				),
			);

			expect(refusal).toEqual(expect.any(RangeError));
		});
	});

	describe("when the broker confirms acknowledgements it does not take", () => {
		it.each(["receipt", "cache"])(
			"fails the run, since the %s subscription's deliveries stay pending",
			async (subscription) => {
				const controls = serverLongOutageControls(server, clock);

				const failure = await rejectionOf(
					runOnClock(
						clock,
						longOutageScenario({
							...controls,
							broker: droppingAcknowledgements(
								controls.broker,
								({ name }) => name === subscription,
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
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when an event settled after the outage comes again", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverLongOutageControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					longOutageScenario({
						...controls,
						broker: repeatingDeliveries(controls.broker, () => true),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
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

			expect(failure).toEqual(anError(LostBroadcastPositionError));
		});
	});
});
