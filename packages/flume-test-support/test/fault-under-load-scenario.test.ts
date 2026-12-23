import { beforeEach, describe, expect, it } from "bun:test";
import { Topic } from "@joaofnds/flume";
import { FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { elapsed } from "../src/elapsed";
import { faultUnderLoadScenario } from "../src/fault-under-load-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostEventsError } from "../src/lost-events-error";
import { ReportedGapError } from "../src/reported-gap-error";
import { untilInFlight } from "../src/requests-in-flight";
import { anError } from "./an-error";
import { connectedOnlyWhen } from "./connected-only-when";
import { deleteEveryInstancePosition } from "./delete-every-instance-position";
import { deleteEveryPosition } from "./delete-every-position";
import { DoublingJournal } from "./doubling-journal";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { failingItsClose } from "./failing-its-close";
import { FaultUnderLoadDrill } from "./fault-under-load-drill";
import { LateDeliveries } from "./late-deliveries";
import { losingAcknowledgements } from "./losing-acknowledgements";
import { LosingOnePublish } from "./losing-one-publish";
import { PhasedReads } from "./phased-reads";
import { publishingUnknownWhile } from "./publishing-unknown-while";
import { RedeliveryCount } from "./redelivery-count";
import { refusalsObserved } from "./refusals-observed";
import { repeatingDeliveries } from "./repeating-deliveries";
import { ServerConnections } from "./server-connections";
import { SettledRepeat } from "./settled-repeat";
import { withholdingAnswers } from "./withholding-answers";

const OUTAGE_MS = 100;
const RECONNECT_REPORTED_AFTER_MS = 3_000;

describe(faultUnderLoadScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let drill: FaultUnderLoadDrill;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
		drill = new FaultUnderLoadDrill(server, clock);
	});

	describe("when its delivery bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			const refusal = await drill.failureOf({
				deliverWithinMs: drill.controls.leaseMs,
			});

			expect([refusal, drill.faults]).toEqual([expect.any(RangeError), 0]);
		});
	});

	describe("when the broker confirms emits on both sides of the fault", () => {
		it("reports each confirmed emit taking effect once", async () => {
			const { confirmedBeforeFault, confirmedAfterFault, effects } =
				await drill.run();

			expect({
				faults: drill.faults,
				confirmedBefore: confirmedBeforeFault > 0,
				confirmedAfter: confirmedAfterFault > 0,
				effects,
			}).toEqual({
				faults: 1,
				confirmedBefore: true,
				confirmedAfter: true,
				effects: confirmedBeforeFault + confirmedAfterFault,
			});
		});
	});

	describe("when only one event is delivered at first", () => {
		it("starts the fault once several handlers run", async () => {
			const deliveries = new LateDeliveries(drill.controls.broker, clock);
			let running = 0;

			await drill.run({
				broker: deliveries.broker,
				fault: async () => {
					running = deliveries.running;
				},
			});

			expect(running).toBeGreaterThanOrEqual(3);
		});
	});

	describe("when the broker stops answering during the fault", () => {
		it("shows the fault the emits and acknowledgements that wait on an answer", async () => {
			const answers = Promise.withResolvers<void>();
			let withheld: Promise<void> | undefined;
			let waited = { emits: 0, acknowledgements: 0 };

			await drill.run({
				broker: withholdingAnswers(drill.controls.broker, () => withheld),
				fault: async (requests) => {
					withheld = answers.promise;
					await untilInFlight(requests, clock);
					waited = {
						emits: requests.emits,
						acknowledgements: requests.acknowledgements,
					};
					withheld = undefined;
					answers.resolve();
				},
			});

			expect(
				Math.min(waited.emits, waited.acknowledgements),
			).toBeGreaterThanOrEqual(3);
		});
	});

	describe("when the broker answers during the fault", () => {
		it("shows the fault no request in flight", async () => {
			let waited = { emits: Number.NaN, acknowledgements: Number.NaN };

			await drill.run({
				fault: async (requests) => {
					await elapsed(1, clock);
					waited = {
						emits: requests.emits,
						acknowledgements: requests.acknowledgements,
					};
				},
			});

			expect(waited).toEqual({ emits: 0, acknowledgements: 0 });
		});
	});

	describe("when the broker's connection drops and comes back", () => {
		it("reports the broker disconnected, then connected again", async () => {
			const connections = new ServerConnections(server);

			const { connectedStates } = await drill.run({
				broker: connections.broker,
				fault: async () => {
					connections.drop();
					await elapsed(OUTAGE_MS, clock);
					connections.restore();
				},
			});

			expect(connectedStates).toEqual([true, false, true]);
		});
	});

	describe("when the broker reports itself connected only after it confirms emits again", () => {
		it("reports the broker connected again before the run ends", async () => {
			let reportsConnected = true;

			const { connectedStates } = await drill.run({
				broker: connectedOnlyWhen(
					drill.controls.broker,
					() => reportsConnected,
				),
				confirmAgainWithinMs: RECONNECT_REPORTED_AFTER_MS + 2_000,
				fault: async () => {
					reportsConnected = false;
					clock.after(RECONNECT_REPORTED_AFTER_MS, () => {
						reportsConnected = true;
					});
				},
			});

			expect(connectedStates).toEqual([true, false, true]);
		});
	});

	describe("when the broker's publishes come back unknown during the fault", () => {
		it("reads the broker apart from flume only once the fault is over", async () => {
			const unknown = Promise.withResolvers<void>();
			const reads = new PhasedReads(
				drill.controls.storedEvents,
				() => drill.faulted && !drill.faulting,
			);

			await drill.run({
				broker: publishingUnknownWhile(
					drill.controls.broker,
					() => drill.faulting,
					unknown.resolve,
				),
				storedEvents: reads,
				fault: async () => {
					await unknown.promise;
					await elapsed(OUTAGE_MS, clock);
				},
			});

			expect(reads.phases).toEqual(new Set(["after it"]));
		});
	});

	describe("when an emit that came back unknown reaches one subscription and the broker then lacks it", () => {
		it("fails the run with the subscription it never reached", async () => {
			const failure = await drill.failureOf({
				broker: (instance) =>
					new LosingOnePublish(drill.controls.broker(instance), {
						healthy: server.broker(instance.id),
						losing: () => drill.faulted,
					}),
			});

			expect(failure).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						[
							'"receipt" on "orders" in "fault-under-load"',
							[expect.any(String)],
						],
					]),
				}),
			);
		});
	});

	describe("when the fault ends the subscription", () => {
		it("fails the run with the events it never handled", async () => {
			const topic = new Topic(drill.controls.topic);

			const failure = await drill.failureOf({
				fault: async () => {
					await elapsed(1, clock);
					deleteEveryPosition(server, topic);
				},
			});

			expect(failure).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						['"receipt" on "orders" in "fault-under-load"', ["e4", "e5"]],
					]),
				}),
			);
		});
	});

	describe("when the fault removes the broadcast position of a live instance", () => {
		it("fails the run naming the subscription that reported a gap", async () => {
			const topic = new Topic(drill.controls.topic);

			const failure = await drill.failureOf({
				fault: async () => deleteEveryInstancePosition(server, topic),
			});

			expect(failure).toEqual(
				anError(ReportedGapError, { subscriptions: ["cache"] }),
			);
		});
	});

	describe("when the broker no longer holds the live instance's broadcast position", () => {
		it("fails the run with that position", async () => {
			const failure = await drill.failureOf({
				positions: { has: async () => false },
			});

			expect(failure).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({
						subscription: expect.objectContaining({ name: "cache" }),
					}),
				}),
			);
		});
	});

	describe("when an event comes again before the fault", () => {
		it("fails the run with that repeat", async () => {
			const failure = await drill.failureOf({
				broker: repeatingDeliveries(
					drill.controls.broker,
					() => !drill.faulted,
				),
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the fault loses acknowledgements for longer than a lease", () => {
		it("accepts the events delivered again once their leases end", async () => {
			const redeliveries = new RedeliveryCount();

			await drill.run({
				broker: redeliveries.through(
					losingAcknowledgements(drill.controls.broker, () => drill.faulting),
				),
				fault: () => elapsed(drill.controls.leaseMs + OUTAGE_MS, clock),
			});

			expect(redeliveries.count).toBeGreaterThan(0);
		});
	});

	describe("when an event settled before the fault comes again during it", () => {
		it("fails the run with that repeat", async () => {
			const settled = new SettledRepeat(server);

			const failure = await drill.failureOf({
				broker: settled.watching(drill.controls.broker, "receipt"),
				fault: () => settled.repeat(),
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when a settled event comes again after the fault", () => {
		it("fails the run with that repeat", async () => {
			const failure = await drill.failureOf({
				broker: repeatingDeliveries(drill.controls.broker, () => drill.faulted),
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the broker confirms acknowledgements it does not take", () => {
		it.each(["receipt", "cache"])(
			"fails the run, since the %s subscription's deliveries stay pending",
			async (subscription) => {
				const failure = await drill.failureOf({
					broker: droppingAcknowledgements(
						drill.controls.broker,
						({ name }) => name === subscription,
					),
				});

				expect(failure).toEqual(
					anError(ConditionUnmetError, {
						condition: "the broker holds no delivery pending",
					}),
				);
			},
		);
	});

	describe("when an emit takes effect twice", () => {
		it("fails the run with that duplicate", async () => {
			const failure = await drill.failureOf({ journal: new DoublingJournal() });

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "multiple-effects" }),
			);
		});
	});

	describe("when a failing run's stop also fails", () => {
		it("reports both failures", async () => {
			const refusal = new Error("the connection refuses to close");

			const failure = await drill.failureOf({
				broker: failingItsClose(server, refusal),
				journal: new DoublingJournal(),
			});

			expect(failure).toEqual(
				anError(AggregateError, {
					errors: [
						anError(LedgerEvidenceError, { problem: "multiple-effects" }),
						refusal,
					],
				}),
			);
		});
	});

	describe("when the broker refuses emits during the fault", () => {
		it("reports each confirmed emit taking effect once", async () => {
			const refused = Promise.withResolvers<void>();
			const connections = new ServerConnections(server);

			const { confirmedBeforeFault, confirmedAfterFault, effects } =
				await drill.run({
					broker: refusalsObserved(connections.broker, refused.resolve),
					fault: async () => {
						connections.drop();
						await refused.promise;
						connections.restore();
					},
				});

			expect(effects).toBe(confirmedBeforeFault + confirmedAfterFault);
		});
	});
});
