import { beforeEach, describe, expect, it } from "bun:test";
import {
	broadcastThresholdMs,
	PublishRefusedError,
	PublishUnknownError,
	SettlementUnconfirmedError,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import { FakeClock, FakeRandom, FakeServer } from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { elapsed } from "../src/elapsed";
import { failoverScenario } from "../src/failover-scenario";
import { LedgerEvidenceError } from "../src/ledger-evidence-error";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostConfirmedEmitsError } from "../src/lost-confirmed-emits-error";
import { LostEventsError } from "../src/lost-events-error";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";
import { UnreplicatedDeliveryError } from "../src/unreplicated-delivery-error";
import { anError } from "./an-error";
import { answeringStalledExtensionsFenced } from "./answering-stalled-extensions-fenced";
import { droppingAcknowledgements } from "./dropping-acknowledgements";
import { keepingHolderDeliveries } from "./keeping-holder-deliveries";
import { losingOnePublish } from "./losing-one-publish";
import { publishingAfterFailover } from "./publishing-after-failover";
import { rejectionOf } from "./rejection-of";
import { repeatingDeliveries } from "./repeating-deliveries";
import { runOnClock } from "./run-on-clock";
import { serverFailoverControls } from "./server-failover-controls";
import { SettledRepeat } from "./settled-repeat";

describe(failoverScenario, () => {
	let clock: FakeClock;
	let server: FakeServer;

	beforeEach(() => {
		clock = new FakeClock();
		server = new FakeServer({ clock });
	});

	it("reports the held delivery run by both holders, what the holder's extensions found after the failover, its acknowledgement and its hand-backs", async () => {
		const evidence = await runOnClock(
			clock,
			failoverScenario(serverFailoverControls(server, clock)),
		);

		expect(evidence).toEqual({
			held: { deliveries: 3, effects: 1, parking: 0 },
			extensionsAfterFailover: ["fenced"],
			holderAcknowledgements: 1,
			holderHandBacks: 0,
			storedAfterFailover: expect.any(Number),
		});
	});

	it("resumes the holder only once the broker delivers the held event again after the failover", async () => {
		const controls = serverFailoverControls(server, clock);
		let failedOver = false;
		let deliveredAgain = 0;
		let deliveredAgainBeforeResume = 0;

		await runOnClock(
			clock,
			failoverScenario({
				...controls,
				broker: (role) => (instance) =>
					tappedBroker(controls.broker(role)(instance), {
						delivered: (_sub, message) => {
							if (failedOver && message.deliveryCount > 1) deliveredAgain += 1;
							return message;
						},
					}),
				failover: async () => {
					await controls.failover();
					failedOver = true;
				},
				resumeHolder: async () => {
					deliveredAgainBeforeResume = deliveredAgain;
					await controls.resumeHolder();
				},
			}),
		);

		expect(deliveredAgainBeforeResume).toBe(1);
	});

	it("reports an extension the holder asked for while stalled once it is answered after the resume", async () => {
		const controls = serverFailoverControls(server, clock);

		const evidence = await runOnClock(
			clock,
			failoverScenario(answeringStalledExtensionsFenced(controls)),
		);

		expect(evidence.extensionsAfterFailover).toEqual(["fenced"]);
	});

	it("accepts the held event delivered again when the replica held it settled at another destination only", async () => {
		const controls = serverFailoverControls(server, clock);
		const delivered: string[] = [];

		const evidence = await runOnClock(
			clock,
			failoverScenario({
				...keepingHolderDeliveries(controls, delivered),
				settledOnReplica: async ({ subscription }) =>
					subscription === "cache" ? [...delivered] : [],
			}),
		);

		expect(evidence.held.deliveries).toBe(3);
	});

	it("reads stored events only once the failover is over", async () => {
		const controls = serverFailoverControls(server, clock);
		const reads: string[] = [];
		let cut = false;

		await runOnClock(
			clock,
			failoverScenario({
				...controls,
				broker: (role) => (instance) => {
					const broker = controls.broker(role)(instance);
					const publish = broker.publish.bind(broker);

					broker.publish = async (topic, body, eventId) => {
						if (!cut) return publish(topic, body, eventId);

						throw new PublishUnknownError("deadline", eventId);
					};

					return broker;
				},
				storedEvents: {
					has: async (event) => {
						reads.push(cut ? "before the failover" : "after it");
						return controls.storedEvents.has(event);
					},
				},
				stallHolder: async () => {
					cut = true;
					await controls.stallHolder();
				},
				failover: async () => {
					await controls.failover();
					cut = false;
				},
			}),
		);

		expect(new Set(reads)).toEqual(new Set(["after it"]));
	});

	it("checks the claimant's broadcast position only once the holder has observed it twice after the failover, the dead-position threshold apart", async () => {
		const controls = serverFailoverControls(server, clock);
		const longestPeriods = new FakeRandom(0.999);
		const observedAt: number[] = [];
		let failedOver = false;
		let observedForMs = 0;

		await runOnClock(
			clock,
			failoverScenario({
				...controls,
				random: longestPeriods,
				broker: (role) => (instance) =>
					tappedBroker(controls.broker(role)(instance), {
						delivered: (_sub, message) => message,
						observe: async (read) => {
							if (failedOver && role === "holder")
								observedAt.push(clock.monotonicNow());
							return read();
						},
					}),
				positions: {
					has: async (position) => {
						observedForMs = Math.max(...observedAt) - Math.min(...observedAt);
						return controls.positions.has(position);
					},
				},
				failover: async () => {
					await controls.failover();
					failedOver = true;
				},
			}),
		);

		expect(observedForMs).toBeGreaterThanOrEqual(
			broadcastThresholdMs(controls.leaseMs),
		);
	});

	it("counts an emit a read found stored after the failover", async () => {
		const controls = serverFailoverControls(server, clock);

		const evidence = await runOnClock(
			clock,
			failoverScenario({
				...publishingAfterFailover(controls, async (stored, eventId) => {
					await stored();
					throw new PublishUnknownError("deadline", eventId);
				}),
				storedEvents: { has: async () => true },
			}),
		);

		expect(evidence.storedAfterFailover).toBeGreaterThan(0);
	});

	describe("when the replica held the held event settled and the new primary delivers it again", () => {
		it("fails the run with that repeat", async () => {
			const controls = serverFailoverControls(server, clock);
			const delivered: string[] = [];

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...keepingHolderDeliveries(controls, delivered),
						settledOnReplica: async () => [...delivered],
					}),
				),
			);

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
			const controls = serverFailoverControls(server, clock, {
				handBackAfterMs: 0,
			});
			const delivered: string[] = [];

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...keepingHolderDeliveries(controls, delivered),
						settledOnReplica: async () => [...delivered],
						failover: async () => {
							await controls.failover();
							await elapsed(1, clock);
						},
					}),
				),
			);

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
				const controls = serverFailoverControls(server, clock);
				const settled = new SettledRepeat(server);

				const failure = await rejectionOf(
					runOnClock(
						clock,
						failoverScenario({
							...controls,
							broker: (role) =>
								settled.watching(controls.broker(role), subscription),
							settledOnReplica: async (destination) =>
								destination.subscription === subscription ? [settled.id] : [],
							failover: async () => {
								await controls.failover();
								await settled.repeat();
							},
						}),
					),
				);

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
			const controls = serverFailoverControls(server, clock);
			let failedOver = false;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						broker: (role) =>
							repeatingDeliveries(controls.broker(role), () => failedOver),
						failover: async () => {
							await controls.failover();
							failedOver = true;
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the new primary delivers the held event again only after a lease", () => {
		it("fails the run", async () => {
			const leaseMs = 6_000;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...serverFailoverControls(server, clock, {
							handBackAfterMs: leaseMs + 500,
						}),
						leaseMs,
					}),
				),
			);

			expect(failure).toEqual(
				anError(ConditionUnmetError, { withinMs: leaseMs }),
			);
		});
	});

	describe("when an emit that was never confirmed reaches one subscription and dies with the old primary", () => {
		it("owes it to no subscription", async () => {
			const controls = serverFailoverControls(server, clock);
			let replicating = true;

			const evidence = await runOnClock(
				clock,
				failoverScenario({
					...controls,
					broker: (role) =>
						losingOnePublish(controls.broker(role), server, () => !replicating),
					stopReplication: async () => {
						replicating = false;
					},
				}),
			);

			expect(evidence.held.effects).toBe(1);
		});
	});

	describe("when the broker confirms acknowledgements it does not take", () => {
		it("fails the run with the repeats that follow", async () => {
			const controls = serverFailoverControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						broker: (role) =>
							droppingAcknowledgements(controls.broker(role), () => true),
					}),
				),
			);

			expect(failure).toEqual(
				anError(LedgerEvidenceError, { problem: "repeated-delivery" }),
			);
		});
	});

	describe("when the new primary still holds a delivery pending once every event took effect", () => {
		it.each(["receipt", "cache"])(
			"fails the run, since the %s subscription is not settled",
			async (unsettled) => {
				const failure = await rejectionOf(
					runOnClock(
						clock,
						failoverScenario({
							...serverFailoverControls(server, clock),
							pending: {
								count: async ({ subscription }) =>
									Number(subscription === unsettled),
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

	describe("when an emit after the failover is confirmed but never stored", () => {
		it("fails the run with the events never handled", async () => {
			const controls = serverFailoverControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario(publishingAfterFailover(controls, async () => {})),
				),
			);

			expect(failure).toEqual(anError(LostEventsError));
		});
	});

	describe("when the broker refuses every emit after the failover", () => {
		it("reports none stored after it", async () => {
			const controls = serverFailoverControls(server, clock);

			const evidence = await runOnClock(
				clock,
				failoverScenario(
					publishingAfterFailover(controls, async (_stored, eventId) => {
						throw new PublishRefusedError("unavailable", eventId);
					}),
				),
			);

			expect(evidence.storedAfterFailover).toBe(0);
		});
	});

	describe("when the read that settles an unknown emit fails", () => {
		it("fails the run with that failure", async () => {
			const unread = new Error(
				"the new primary did not answer the read of an event it lacks",
			);
			const controls = serverFailoverControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...publishingAfterFailover(controls, async (_stored, eventId) => {
							throw new PublishUnknownError("deadline", eventId);
						}),
						storedEvents: {
							has: async (event) => {
								if (await controls.storedEvents.has(event)) return true;

								throw unread;
							},
						},
					}),
				),
			);

			expect(failure).toEqual(
				anError(AggregateError, {
					errors: [
						anError(LedgerEvidenceError, {
							problem: "unsettled-outcome",
							cause: unread,
						}),
						anError(AggregateError, {
							errors: expect.arrayContaining([
								anError(AggregateError, {
									errors: expect.arrayContaining([unread]),
								}),
							]),
						}),
					],
				}),
			);
		});
	});

	describe("when the holder's acknowledgement fails", () => {
		it("fails the run without counting it", async () => {
			const controls = serverFailoverControls(server, clock);

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						broker: (role) => (instance) => {
							const broker = controls.broker(role)(instance);

							if (role === "claimant") return broker;

							return tappedBroker(broker, {
								delivered: (_sub, message) =>
									overridingSettlements(message, {
										ack: async () => {
											throw new SettlementUnconfirmedError();
										},
									}),
							});
						},
					}),
				),
			);

			expect(failure).toEqual(anError(ConditionUnmetError));
		});
	});

	describe("when its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			const controls = serverFailoverControls(server, clock);
			let stops = 0;

			const refusal = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						settleWithinMs: controls.leaseMs,
						stopReplication: async () => {
							stops += 1;
						},
					}),
				),
			);

			expect([refusal, stops]).toEqual([expect.any(RangeError), 0]);
		});
	});

	describe("when the replica does not hold the held event at the holder's count", () => {
		it("fails the run before the failover", async () => {
			let failovers = 0;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...serverFailoverControls(server, clock),
						deliveryCountOnReplica: async () => 0,
						failover: async () => {
							failovers += 1;
						},
					}),
				),
			);

			expect([failure, failovers]).toEqual([
				anError(UnreplicatedDeliveryError, { deliveryCount: 1, onReplica: 0 }),
				0,
			]);
		});
	});

	describe("when the replica takes the claimant's claim of the held event", () => {
		it("fails the run before the failover", async () => {
			const controls = serverFailoverControls(server, clock);
			let claimed = false;
			let failovers = 0;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						broker: (role) => (instance) =>
							tappedBroker(controls.broker(role)(instance), {
								delivered: (_sub, message) => {
									if (role === "claimant" && message.deliveryCount > 1)
										claimed = true;
									return message;
								},
							}),
						deliveryCountOnReplica: async (delivery) =>
							claimed ? 2 : controls.deliveryCountOnReplica(delivery),
						failover: async () => {
							failovers += 1;
						},
					}),
				),
			);

			expect([failure, failovers]).toEqual([
				anError(UnreplicatedDeliveryError, { deliveryCount: 1, onReplica: 2 }),
				0,
			]);
		});
	});

	describe("when the failover fails while the holder is stalled", () => {
		it("resumes the holder before stopping it", async () => {
			const controls = serverFailoverControls(server, clock);
			const refused = new Error("the replica refused the promotion");
			let resumes = 0;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						failover: async () => {
							throw refused;
						},
						resumeHolder: async () => {
							resumes += 1;
							await controls.resumeHolder();
						},
					}),
				),
			);

			expect([failure, resumes]).toEqual([refused, 1]);
		});
	});

	describe("when the new primary lacks an emit confirmed before the failover", () => {
		it("fails the run with that emit", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...serverFailoverControls(server, clock),
						storedEvents: { has: async () => false },
					}),
				),
			);

			expect(failure).toEqual(
				anError(LostConfirmedEmitsError, {
					keys: expect.arrayContaining(["e0"]),
				}),
			);
		});
	});

	describe("when the holder cannot observe the claimant's broadcast position after the failover", () => {
		it("fails the run, since nothing there could have deleted it", async () => {
			const controls = serverFailoverControls(server, clock);
			let failedOver = false;

			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...controls,
						broker: (role) => (instance) =>
							tappedBroker(controls.broker(role)(instance), {
								delivered: (_sub, message) => message,
								observe: async (read) => {
									if (failedOver && role === "holder")
										throw new TopologyReadRefusedError("disconnected");

									return read();
								},
							}),
						failover: async () => {
							await controls.failover();
							failedOver = true;
						},
					}),
				),
			);

			expect(failure).toEqual(anError(ConditionUnmetError));
		});
	});

	describe("when the broker no longer holds the claimant's broadcast position", () => {
		it("fails the run with that position", async () => {
			const failure = await rejectionOf(
				runOnClock(
					clock,
					failoverScenario({
						...serverFailoverControls(server, clock),
						positions: { has: async () => false },
					}),
				),
			);

			expect(failure).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({
						subscription: expect.objectContaining({ name: "cache" }),
					}),
				}),
			);
		});
	});
});
