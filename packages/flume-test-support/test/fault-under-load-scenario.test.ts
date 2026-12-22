import { beforeEach, describe, expect, it } from "bun:test";
import { PublishUnknownError, Topic } from "@joaofnds/flume";
import { FakeBroker, FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { elapsed } from "../src/elapsed";
import { faultUnderLoadScenario } from "../src/fault-under-load-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostEventsError } from "../src/lost-events-error";
import { ReportedGapError } from "../src/reported-gap-error";
import { anError } from "./an-error";
import { DoublingJournal } from "./doubling-journal";
import { losingOnePublish } from "./losing-one-publish";
import { refusalsObserved } from "./refusals-observed";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverFaultUnderLoadControls } from "./server-fault-under-load-controls";

const OUTAGE_MS = 100;
/** Longer than a run whose emits are confirmed again at once takes to verify its effects. */
const RECONNECT_REPORTED_AFTER_MS = 3_000;

describe(faultUnderLoadScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	describe("when its delivery bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			let faults = 0;
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				faults += 1;
			});

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...controls,
						deliverWithinMs: controls.leaseMs,
					}),
				),
			);

			expect([refusal, faults]).toEqual([expect.any(RangeError), 0]);
		});
	});

	describe("when the broker confirms emits on both sides of the fault", () => {
		it("reports each confirmed emit taking effect once", async () => {
			let faults = 0;

			const { confirmedBeforeFault, confirmedAfterFault, effects } =
				await runOnClock(
					clock,
					faultUnderLoadScenario(
						serverFaultUnderLoadControls(server, clock, async () => {
							faults += 1;
						}),
					),
				);

			expect([
				faults,
				confirmedBeforeFault > 0,
				confirmedAfterFault > 0,
				effects,
			]).toEqual([1, true, true, confirmedBeforeFault + confirmedAfterFault]);
		});
	});

	describe("when the broker's connection drops and comes back", () => {
		it("reports the broker disconnected, then connected again", async () => {
			const connected: FakeBroker[] = [];

			const { connectedStates } = await runOnClock(
				clock,
				faultUnderLoadScenario({
					...serverFaultUnderLoadControls(server, clock, async () => {
						for (const broker of connected) broker.dropConnection();
						await elapsed(OUTAGE_MS, clock);
						for (const broker of connected) broker.restoreConnection();
					}),
					broker: (instance) => {
						const broker = server.connect(instance);
						connected.push(broker);
						return broker;
					},
				}),
			);

			expect(connectedStates).toEqual([true, false, true]);
		});
	});

	describe("when the broker reports itself connected only after it confirms emits again", () => {
		it("reports the broker connected again before the run ends", async () => {
			let reportsConnected = true;

			const { connectedStates } = await runOnClock(
				clock,
				faultUnderLoadScenario({
					...serverFaultUnderLoadControls(server, clock, async () => {
						reportsConnected = false;
						clock.after(RECONNECT_REPORTED_AFTER_MS, () => {
							reportsConnected = true;
						});
					}),
					confirmAgainWithinMs: RECONNECT_REPORTED_AFTER_MS + 2_000,
					broker: (instance) => {
						const broker = server.connect(instance);
						Object.defineProperty(broker, "connected", {
							get: () => reportsConnected,
						});
						return broker;
					},
				}),
			);

			expect(connectedStates).toEqual([true, false, true]);
		});
	});

	describe("when the broker's publishes come back unknown during the fault", () => {
		it("reads the broker apart from flume only once the fault is over", async () => {
			let faulting = false;
			const unknown = Promise.withResolvers<void>();
			const reads: ("during the fault" | "after it")[] = [];

			await runOnClock(
				clock,
				faultUnderLoadScenario({
					...serverFaultUnderLoadControls(server, clock, async () => {
						faulting = true;
						await unknown.promise;
						await elapsed(OUTAGE_MS, clock);
						faulting = false;
					}),
					broker: (instance) => {
						const broker = server.connect(instance);
						const publish = broker.publish.bind(broker);
						broker.publish = async (topic, body, eventId) => {
							if (!faulting) return publish(topic, body, eventId);
							unknown.resolve();
							throw new PublishUnknownError("deadline", eventId);
						};
						return broker;
					},
					storedEvents: {
						has: async () => {
							reads.push(faulting ? "during the fault" : "after it");
							return false;
						},
					},
				}),
			);

			expect(reads).toEqual(expect.arrayContaining(["after it"]));
			expect(reads).not.toContain("during the fault");
		});
	});

	describe("when an emit that came back unknown reaches one subscription and the broker then lacks it", () => {
		it("fails the run with the subscription it never reached", async () => {
			let faulted = false;
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				faulted = true;
			});

			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...controls,
						broker: losingOnePublish(controls.broker, server, () => faulted),
					}),
				),
			);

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
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				const topic = new Topic(controls.topic);
				for (const position of server.listSubscriptions(topic))
					server.deletePosition(position);
			});

			const failure = await rejectionOf(
				runOnClock(clock, faultUnderLoadScenario(controls)),
			);

			expect(failure).toBeInstanceOf(LostEventsError);
		});
	});

	describe("when the fault removes the broadcast position of a live instance", () => {
		it("fails the run naming the subscription that reported a gap", async () => {
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				const topic = new Topic(controls.topic);
				for (const position of server.instancePositions(topic, 0))
					server.deleteInstancePosition(position);
			});

			const failure = await rejectionOf(
				runOnClock(clock, faultUnderLoadScenario(controls)),
			);

			expect(failure).toEqual(
				anError(ReportedGapError, { subscriptions: ["cache"] }),
			);
		});
	});

	describe("when the broker no longer holds the live instance's broadcast position", () => {
		it("fails the run with that position", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...serverFaultUnderLoadControls(server, clock, async () => {}),
						positions: { has: async () => false },
					}),
				),
			);

			expect(failure).toEqual(anError(LostBroadcastPositionError));
		});
	});

	describe("when an emit takes effect twice", () => {
		it("fails the run with that duplicate", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...serverFaultUnderLoadControls(server, clock, async () => {}),
						journal: new DoublingJournal(),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "multiple-effects" }),
			);
		});
	});

	describe("when a failing run's stop also fails", () => {
		it("reports both failures", async () => {
			const refusal = new Error("the connection refuses to close");

			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...serverFaultUnderLoadControls(server, clock, async () => {}),
						broker: (instance) => {
							const broker = server.connect(instance);
							broker.failClosesWith(refusal);
							return broker;
						},
						journal: new DoublingJournal(),
					}),
				),
			);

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
			const connected: FakeBroker[] = [];

			const { confirmedBeforeFault, confirmedAfterFault, effects } =
				await runOnClock(
					clock,
					faultUnderLoadScenario({
						...serverFaultUnderLoadControls(server, clock, async () => {
							for (const broker of connected) broker.dropConnection();
							await refused.promise;
							for (const broker of connected) broker.restoreConnection();
						}),
						broker: refusalsObserved(server, refused, connected),
					}),
				);

			expect(effects).toBe(confirmedBeforeFault + confirmedAfterFault);
		});
	});
});
