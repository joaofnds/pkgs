import { beforeEach, describe, expect, it } from "bun:test";

import {
	PublishRefusedError,
	PublishUnknownError,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { broadcastThresholdMs } from "@joaofnds/flume/adapter";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";

import { ConditionUnmetError } from "../src/condition-unmet-error";
import { elapsed } from "../src/elapsed";
import { FailoverRole, failoverScenario } from "../src/failover-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostConfirmedEmitsError } from "../src/lost-confirmed-emits-error";
import { LostEventsError } from "../src/lost-events-error";
import { UnhandedSettlementError } from "../src/unhanded-settlement-error";
import { UnreplicatedDeliveryError } from "../src/unreplicated-delivery-error";
import { anError } from "./an-error";
import { answeringStalledExtensionsFenced } from "./answering-stalled-extensions-fenced";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { FailingOnMiss } from "./failing-on-miss";
import { FailoverDrill } from "./failover-drill";
import { failuresIn } from "./failures-in";
import { keepingHolderDeliveries } from "./keeping-holder-deliveries";
import { losingAcknowledgements } from "./losing-acknowledgements";
import { LosingOnePublish } from "./losing-one-publish";
import { observingClose } from "./observing-close";
import { PhasedReads } from "./phased-reads";
import { publishingAfterFailover } from "./publishing-after-failover";
import { publishingUnknownWhile } from "./publishing-unknown-while";
import { RedeliveryCount } from "./redelivery-count";
import { repeatingDeliveries } from "./repeating-deliveries";
import { settledAt } from "./settled-at";
import { SettledRepeat } from "./settled-repeat";
import { tappingHolderObservations } from "./tapping-holder-observations";
import { TimedPositionCheck } from "./timed-position-check";

const HIGHEST_FRACTION = 0.999;
const CLAIMANT_ID = "08090a0b0c0d0e0f";

describe(failoverScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;
	let drill: FailoverDrill;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
		drill = new FailoverDrill(server, clock);
	});

	it("reports the held delivery run by both holders, what the holder's extensions found after the failover, its acknowledgement and its hand-backs", async () => {
		const evidence = await drill.run();

		expect(evidence).toEqual({
			held: { deliveries: 3, effects: 1, parking: 0 },
			extensionsAfterFailover: ["fenced"],
			holderAcknowledgements: 1,
			holderHandBacks: 0,
			storedAfterFailover: expect.any(Number),
		});
	});

	it("resumes the holder only once the broker delivers the held event again after the failover", async () => {
		const redeliveries = new RedeliveryCount();
		let redeliveriesBeforeResume = 0;

		await drill.run({
			broker: (role) =>
				redeliveries.through(
					drill.controls.broker(role),
					() => drill.failedOver,
				),
			resumeHolder: async () => {
				redeliveriesBeforeResume = redeliveries.count;
				await drill.controls.resumeHolder();
			},
		});

		expect(redeliveriesBeforeResume).toBe(1);
	});

	it("reports an extension the holder asked for while stalled once it is answered after the resume", async () => {
		const evidence = await drill.run(
			answeringStalledExtensionsFenced(drill.controls),
		);

		expect(evidence.extensionsAfterFailover).toEqual(["fenced"]);
	});

	it("reads stored events only once the failover is over", async () => {
		const reads = new PhasedReads(
			drill.controls.storedEvents,
			() => drill.failedOver,
		);
		let stalled = false;

		await drill.run({
			broker: (role) =>
				publishingUnknownWhile(
					drill.controls.broker(role),
					() => stalled && !drill.failedOver,
				),
			storedEvents: reads,
			stallHolder: async () => {
				stalled = true;
				await drill.controls.stallHolder();
			},
		});

		expect(reads.phases).toEqual(new Set(["after it"]));
	});

	it("checks the claimant's broadcast position only once the holder has observed it twice after the failover, the dead-position threshold apart", async () => {
		const check = new TimedPositionCheck(drill, clock);

		await drill.run({
			...check.controls,
			random: new FakeRandom(HIGHEST_FRACTION),
		});

		expect(check.observedForMs).toBeGreaterThanOrEqual(
			broadcastThresholdMs(drill.controls.leaseMs),
		);
	});

	it("counts an emit a read found stored after the failover", async () => {
		const evidence = await drill.run({
			...publishingAfterFailover(drill.controls, async (stored, event) => {
				await stored();
				throw new PublishUnknownError("deadline", event);
			}),
			storedEvents: { has: async () => true },
		});

		expect(evidence.storedAfterFailover).toBeGreaterThan(0);
	});

	describe("when the replica held the held event settled and the new primary delivers it again", () => {
		it("fails the run with that repeat", async () => {
			const delivered: string[] = [];

			const failure = await drill.failureOf({
				...keepingHolderDeliveries(drill.controls, delivered),
				settledOnReplica: async () => Array.from(delivered),
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, {
					key: "held",
					problem: "repeated-delivery",
				}),
			);
		});
	});

	describe("when the new primary repeats an event the replica held settled before the failover returns", () => {
		it("fails the run with that repeat", async () => {
			const prompt = new FailoverDrill(server, clock, { handBackAfterMs: 0 });
			const delivered: string[] = [];

			const failure = await prompt.failureOf({
				...keepingHolderDeliveries(prompt.controls, delivered),
				settledOnReplica: async () => Array.from(delivered),
				failover: async () => {
					await prompt.controls.failover();
					await elapsed(1, clock);
				},
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, {
					key: "held",
					problem: "repeated-delivery",
				}),
			);
		});
	});

	describe("when the new primary repeats an event of the load that the replica held settled", () => {
		it.each(["receipt", "cache"])(
			"fails the run with that repeat at the %s subscription",
			async (subscription) => {
				const settled = new SettledRepeat(server);

				const failure = await drill.failureOf({
					broker: (role) =>
						settled.watching(drill.controls.broker(role), subscription),
					settledOnReplica: settledAt(subscription, () => [settled.id]),
					failover: async () => {
						await drill.controls.failover();
						await settled.repeat();
					},
				});

				expect(failure).toEqual(
					anError(LedgerEvidenceError, {
						destination: expect.objectContaining({ subscription }),
						problem: "repeated-delivery",
					}),
				);
			},
		);
	});

	describe("when events settled on the new primary come again", () => {
		it("fails the run with that repeat", async () => {
			const failure = await drill.failureOf({
				broker: (role) =>
					repeatingDeliveries(
						drill.controls.broker(role),
						() => drill.failedOver,
					),
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the new primary delivers the held event again only after a lease", () => {
		it("fails the run", async () => {
			const leaseMs = 6_000;
			const late = new FailoverDrill(server, clock, {
				handBackAfterMs: leaseMs + 500,
			});

			const failure = await late.failureOf({ leaseMs });

			expect(failure).toEqual(
				anError(ConditionUnmetError, { withinMs: leaseMs }),
			);
		});
	});

	describe("when an emit that was never confirmed reaches one subscription and dies with the old primary", () => {
		it("owes it to no subscription", async () => {
			const evidence = await drill.run({
				broker: (role) => (instance) =>
					new LosingOnePublish(drill.controls.broker(role)(instance), {
						healthy: server.broker(instance.id),
						losing: () => drill.stopsReplicating,
					}),
			});

			expect(evidence.held.effects).toBe(1);
		});
	});

	describe("when the replica holds a settled message no instance was handed", () => {
		it("fails the run with that message", async () => {
			const failure = await drill.failureOf({
				settledOnReplica: async () => ["unknown-1"],
			});

			expect(failure).toEqual(
				anError(UnhandedSettlementError, { messageId: "unknown-1" }),
			);
		});
	});

	describe("when the broker confirms acknowledgements it does not take", () => {
		it("fails the run with the repeats that follow", async () => {
			const failure = await drill.failureOf({
				broker: (role) =>
					droppingAcknowledgements(drill.controls.broker(role), () => true),
			});

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the new primary still holds a delivery pending once every event took effect", () => {
		it.each(["receipt", "cache"])(
			"fails the run, since the %s subscription is not settled",
			async (unsettled) => {
				const failure = await drill.failureOf({
					pending: {
						count: async ({ subscription }) =>
							Number(subscription === unsettled),
					},
				});

				expect(failure).toEqual(
					anError(ConditionUnmetError, {
						condition: "the broker holds no delivery pending",
					}),
				);
			},
		);
	});

	describe("when an emit after the failover is confirmed but never stored", () => {
		it("fails the run with the events never handled", async () => {
			const someKeys = expect.arrayContaining([expect.any(String)]);

			const failure = await drill.failureOf(
				publishingAfterFailover(drill.controls, async () => {}),
			);

			expect(failure).toEqual(
				anError(LostEventsError, {
					missing: new Map([
						['"receipt" on "orders" in "failover"', someKeys],
						[
							`"cache" on "orders" in "failover" at instance "${CLAIMANT_ID}"`,
							someKeys,
						],
					]),
				}),
			);
		});
	});

	describe("when the broker refuses every emit after the failover", () => {
		it("reports none stored after it", async () => {
			const evidence = await drill.run(
				publishingAfterFailover(drill.controls, async (_stored, event) => {
					throw new PublishRefusedError("unavailable", event);
				}),
			);

			expect(evidence.storedAfterFailover).toBe(0);
		});
	});

	describe("when the read that settles an unknown emit fails", () => {
		it("fails the run with that failure", async () => {
			const unread = new Error(
				"the new primary did not answer the read of an event it lacks",
			);

			const failure = await drill.failureOf({
				...publishingAfterFailover(drill.controls, async (_stored, event) => {
					throw new PublishUnknownError("deadline", event);
				}),
				storedEvents: new FailingOnMiss(drill.controls.storedEvents, unread),
			});

			expect(failuresIn(failure)).toContainEqual(
				anError(LedgerEvidenceError, {
					problem: "unsettled-outcome",
					cause: unread,
				}),
			);
		});
	});

	describe("when the holder's acknowledgement fails", () => {
		it("fails the run without counting it", async () => {
			const failure = await drill.failureOf({
				broker: (role) =>
					losingAcknowledgements(
						drill.controls.broker(role),
						() => role === "holder",
					),
			});

			expect(failure).toEqual(
				anError(ConditionUnmetError, {
					condition: "the holder acknowledges the held event",
				}),
			);
		});
	});

	describe("when its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			const refusal = await drill.failureOf({
				settleWithinMs: drill.controls.leaseMs,
			});

			expect([refusal, drill.replicationStops]).toEqual([
				expect.any(RangeError),
				0,
			]);
		});
	});

	describe("when the replica does not hold the held event at the holder's count", () => {
		it("fails the run before the failover", async () => {
			const failure = await drill.failureOf({
				deliveryCountOnReplica: async () => 0,
			});

			expect([failure, drill.failovers]).toEqual([
				anError(UnreplicatedDeliveryError, { deliveryCount: 1, onReplica: 0 }),
				0,
			]);
		});
	});

	describe("when the replica takes the claimant's claim of the held event", () => {
		it("fails the run before the failover", async () => {
			const claims = new RedeliveryCount();

			const failure = await drill.failureOf({
				broker: (role) =>
					claims.through(
						drill.controls.broker(role),
						() => role === "claimant",
					),
				deliveryCountOnReplica: async () => 1 + claims.count,
			});

			expect([failure, drill.failovers]).toEqual([
				anError(UnreplicatedDeliveryError, { deliveryCount: 1, onReplica: 2 }),
				0,
			]);
		});
	});

	describe("when the failover fails while the holder is stalled", () => {
		it("resumes the holder before stopping it", async () => {
			const refused = new Error("the replica refused the promotion");
			const resumesAtClose = new Map<FailoverRole, number>();

			const failure = await drill.failureOf({
				broker: (role) =>
					observingClose(drill.controls.broker(role), () => {
						resumesAtClose.set(role, drill.resumes);
					}),
				failover: () => Promise.reject(refused),
			});

			expect({
				failure,
				resumesAtHolderClose: resumesAtClose.get("holder"),
			}).toEqual({ failure: refused, resumesAtHolderClose: 1 });
		});
	});

	describe("when stalling the holder fails", () => {
		it("resumes the holder once", async () => {
			const unanswered = new Error("the stall went unanswered");

			const failure = await drill.failureOf({
				stallHolder: () => Promise.reject(unanswered),
			});

			expect([failure, drill.resumes]).toEqual([unanswered, 1]);
		});
	});

	describe("when the new primary lacks an emit confirmed before the failover", () => {
		it("fails the run with that emit", async () => {
			const failure = await drill.failureOf({
				storedEvents: { has: async () => false },
			});

			expect(failure).toEqual(
				anError(LostConfirmedEmitsError, {
					keys: expect.arrayContaining(["e0"]),
				}),
			);
		});
	});

	describe("when the holder cannot observe the claimant's broadcast position after the failover", () => {
		it("fails the run, since nothing there could have deleted it", async () => {
			const failure = await drill.failureOf({
				broker: tappingHolderObservations(drill, () =>
					Promise.reject(new TopologyReadRefusedError("disconnected")),
				),
			});

			expect(failure).toEqual(
				anError(ConditionUnmetError, {
					condition:
						"the holder has had what it takes to delete the claimant's broadcast position",
				}),
			);
		});
	});

	describe("when the broker no longer holds the claimant's broadcast position", () => {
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

	describe("when the replica held the event settled at another destination only", () => {
		it("accepts the held event delivered again", async () => {
			const delivered: string[] = [];

			const evidence = await drill.run({
				...keepingHolderDeliveries(drill.controls, delivered),
				settledOnReplica: settledAt("cache", () => delivered),
			});

			expect(evidence.held.deliveries).toBe(3);
		});
	});
});
