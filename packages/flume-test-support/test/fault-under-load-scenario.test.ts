import { beforeEach, describe, expect, it } from "bun:test";
import { PublishUnknownError, Topic } from "@joaofnds/flume";
import { FakeBroker, FakeClock, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { elapsed } from "../src/elapsed";
import { faultUnderLoadScenario } from "../src/fault-under-load-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostEventsError } from "../src/lost-events-error";
import { ReportedGapError } from "../src/reported-gap-error";
import { untilInFlight } from "../src/requests-in-flight";
import { tappedBroker } from "../src/tapped-broker";
import { anError } from "./an-error";
import { DoublingJournal } from "./doubling-journal";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { LateDeliveries } from "./late-deliveries";
import { losingAcknowledgements } from "./losing-acknowledgements";
import { losingOnePublish } from "./losing-one-publish";
import { refusalsObserved } from "./refusals-observed";
import { rejectionOf } from "./rejection-of";
import { repeatingDeliveries } from "./repeating-deliveries";
import { runOnClock } from "./run-on-clock";
import { serverFaultUnderLoadControls } from "./server-fault-under-load-controls";
import { SettledRepeat } from "./settled-repeat";
import { withholdingAnswers } from "./withholding-answers";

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

	describe("when only one event is delivered at first", () => {
		it("starts the fault once several handlers run", async () => {
			let running = 0;
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				running = deliveries.running;
			});
			const deliveries = new LateDeliveries(controls.broker, clock);

			await runOnClock(
				clock,
				faultUnderLoadScenario({ ...controls, broker: deliveries.broker }),
			);

			expect(running).toBeGreaterThanOrEqual(3);
		});
	});

	describe("when the broker stops answering during the fault", () => {
		it("shows the fault the emits and acknowledgements that wait on an answer", async () => {
			const answers = Promise.withResolvers<void>();
			let withheld: Promise<void> | undefined;
			let waited: readonly number[] = [];
			const controls = serverFaultUnderLoadControls(
				server,
				clock,
				async (requests) => {
					withheld = answers.promise;
					await untilInFlight(requests, clock);
					waited = [requests.emits, requests.acknowledgements];
					withheld = undefined;
					answers.resolve();
				},
			);

			await runOnClock(
				clock,
				faultUnderLoadScenario({
					...controls,
					broker: withholdingAnswers(controls.broker, () => withheld),
				}),
			);

			expect(Math.min(...waited)).toBeGreaterThanOrEqual(3);
		});
	});

	describe("when the broker answers during the fault", () => {
		it("shows the fault no request in flight", async () => {
			let waited: readonly number[] = [];
			const controls = serverFaultUnderLoadControls(
				server,
				clock,
				async (requests) => {
					await elapsed(1, clock);
					waited = [requests.emits, requests.acknowledgements];
				},
			);

			await runOnClock(clock, faultUnderLoadScenario(controls));

			expect(waited).toEqual([0, 0]);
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
				await elapsed(1, clock);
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

	describe("when an event comes again before the fault", () => {
		it("fails the run with that repeat", async () => {
			let faulted = false;
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				faulted = true;
			});

			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...controls,
						broker: repeatingDeliveries(controls.broker, () => !faulted),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the fault loses acknowledgements for longer than a lease", () => {
		it("accepts the events delivered again once their leases end", async () => {
			let lost = false;
			let repeats = 0;
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				lost = true;
				await elapsed(controls.leaseMs + OUTAGE_MS, clock);
				lost = false;
			});
			const losing = losingAcknowledgements(controls.broker, () => lost);

			await runOnClock(
				clock,
				faultUnderLoadScenario({
					...controls,
					broker: (instance) =>
						tappedBroker(losing(instance), {
							delivered: (_sub, message) => {
								repeats += Number(message.deliveryCount > 1);
								return message;
							},
						}),
				}),
			);

			expect(repeats).toBeGreaterThan(0);
		});
	});

	describe("when an event settled before the fault comes again during it", () => {
		it("fails the run with that repeat", async () => {
			const settled = new SettledRepeat(server);
			const controls = serverFaultUnderLoadControls(server, clock, () =>
				settled.repeat(),
			);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...controls,
						broker: settled.watching(controls.broker, "receipt"),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when a settled event comes again after the fault", () => {
		it("fails the run with that repeat", async () => {
			let faulted = false;
			const controls = serverFaultUnderLoadControls(server, clock, async () => {
				faulted = true;
			});

			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...controls,
						broker: repeatingDeliveries(controls.broker, () => faulted),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the broker confirms acknowledgements it does not take", () => {
		it.each(["receipt", "cache"])(
			"fails the run, since the %s subscription's deliveries stay pending",
			async (subscription) => {
				const controls = serverFaultUnderLoadControls(
					server,
					clock,
					async () => {},
				);

				const failure = await rejectionOf(
					runOnClock(
						clock,
						faultUnderLoadScenario({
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
