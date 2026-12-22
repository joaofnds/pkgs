import { beforeEach, describe, expect, it } from "bun:test";
import { PublishUnknownError, Topic } from "@joaofnds/flume";
import {
	FakeBroker,
	FakeClock,
	FakeRandom,
	FakeServer,
} from "@joaofnds/flume/testing";
import { EffectJournal } from "../src/effect-journal";
import { elapsed } from "../src/elapsed";
import {
	FaultUnderLoadControls,
	faultUnderLoadScenario,
} from "../src/fault-under-load-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostEventsError } from "../src/lost-events-error";
import { ReportedGapError } from "../src/reported-gap-error";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { runOnClock } from "./run-on-clock";
import { serverBroadcastPositions } from "./server-broadcast-positions";

const LEASE_MS = 5_000;
const OUTAGE_MS = 100;
/** Longer than a run whose emits are confirmed again at once takes to verify its effects. */
const RECONNECT_REPORTED_AFTER_MS = 3_000;
const TOPIC = new Topic("orders");

function controlsOn(
	server: FakeServer,
	clock: FakeClock,
	fault: () => Promise<void>,
): FaultUnderLoadControls {
	return {
		clock,
		random: new FakeRandom(),
		topic: TOPIC.name,
		leaseMs: LEASE_MS,
		deliverWithinMs: LEASE_MS + 1_000,
		confirmAgainWithinMs: 1_000,
		broker: (instance) => server.connect(instance),
		storedEvents: { has: async () => false },
		positions: serverBroadcastPositions(server),
		fault,
	};
}

/** Connects to `server`, and resolves `refused` once the broker refuses a publish. */
function refusalsObserved(
	server: FakeServer,
	refused: PromiseWithResolvers<void>,
	connected: FakeBroker[],
): FaultUnderLoadControls["broker"] {
	return (instance) => {
		const broker = server.connect(instance);
		const publish = broker.publish.bind(broker);
		broker.publish = (...args) =>
			publish(...args).catch((error: unknown) => {
				refused.resolve();
				throw error;
			});
		connected.push(broker);
		return broker;
	};
}

/** Writes two records for every commit, as a handler whose effect is not idempotent would. */
class DoublingJournal implements EffectJournal {
	private readonly written = new Map<string, string[]>();

	commit(key: string): void {
		this.written.set(key, [`${key}-first`, `${key}-second`]);
	}

	records(key: string): readonly string[] {
		return this.written.get(key) ?? [];
	}
}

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

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario({
						...controlsOn(server, clock, async () => {
							faults += 1;
						}),
						deliverWithinMs: LEASE_MS,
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
						controlsOn(server, clock, async () => {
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
					...controlsOn(server, clock, async () => {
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
					...controlsOn(server, clock, async () => {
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
					...controlsOn(server, clock, async () => {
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

	describe("when the fault ends the subscription", () => {
		it("fails the run with the events it never handled", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario(
						controlsOn(server, clock, async () => {
							for (const position of server.listSubscriptions(TOPIC))
								server.deletePosition(position);
						}),
					),
				),
			);

			expect(failure).toBeInstanceOf(LostEventsError);
		});
	});

	describe("when the fault removes the broadcast position of a live instance", () => {
		it("fails the run naming the subscription that reported a gap", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					faultUnderLoadScenario(
						controlsOn(server, clock, async () => {
							for (const position of server.instancePositions(TOPIC, 0))
								server.deleteInstancePosition(position);
						}),
					),
				),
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
						...controlsOn(server, clock, async () => {}),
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
						...controlsOn(server, clock, async () => {}),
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
						...controlsOn(server, clock, async () => {}),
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
						...controlsOn(server, clock, async () => {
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
