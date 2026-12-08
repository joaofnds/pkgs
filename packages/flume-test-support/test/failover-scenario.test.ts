import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	EventId,
	Hold,
	JsonCodec,
	PublishRefusedError,
	PublishUnknownError,
	SettlementUnconfirmedError,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import {
	Envelope,
	FakeDeliveredMessage,
	FakeServer,
} from "@joaofnds/flume/testing";
import { ConditionUnmetError } from "../src/condition-unmet-error";
import { FailoverControls, failoverScenario } from "../src/failover-scenario";
import { ledgerKeyOf } from "../src/ledger-key";
import { LostBroadcastPositionError } from "../src/lost-broadcast-position-error";
import { LostConfirmedEmitsError } from "../src/lost-confirmed-emits-error";
import { LostEventsError } from "../src/lost-events-error";
import { tappedBroker } from "../src/tapped-broker";
import { UnreplicatedDeliveryError } from "../src/unreplicated-delivery-error";
import { anError } from "./an-error";
import { rejectionOf } from "./rejection-of";
import { serverBroadcastPositions } from "./server-broadcast-positions";
import { ServerStoredEvents } from "./server-stored-events";

const LEASE_MS = 5_000;
const TOPIC = new Topic("orders");
const RUN_ON_MS = 6_000;
/** How long after the failover the new primary hands back a lost claim, as its claimant's next read cycle does once it reconnects. */
const RECLAIM_AFTER_FAILOVER_MS = 100;

const codec = new JsonCodec();

/** The ledger key `message` carries. */
function keyOf(message: DeliveredMessage): string {
	return ledgerKeyOf(codec.decode(Envelope.parse(message.body).payload));
}

/** `message`, with the settlements `overrides` names replaced. */
function overriding(
	message: DeliveredMessage,
	overrides: {
		readonly ack?: () => Promise<void>;
		readonly extend?: () => Promise<Hold>;
	},
): DeliveredMessage {
	return {
		invalidFrame: message.invalidFrame,
		topic: message.topic,
		route: message.route,
		id: message.id,
		body: message.body,
		deliveryCount: message.deliveryCount,
		storedAtMs: message.storedAtMs,
		instanceId: message.instanceId,
		park: (destination, frame) => message.park(destination, frame),
		nack: (delayMs) => message.nack(delayMs),
		extend: overrides.extend ?? (() => message.extend()),
		ack: overrides.ack ?? (() => message.ack()),
	};
}

/** `message`, whose acknowledgement never reaches the server and is kept in `lost` instead, as a claim's is on a primary whose replica never saw the claim. */
function withLostAcknowledgement(
	message: DeliveredMessage,
	lost: DeliveredMessage[],
): DeliveredMessage {
	return overriding(message, {
		ack: async () => {
			lost.push(message);
		},
	});
}

/** Runs the scenario on a fake server standing for the old primary and the replica both. The stall holds every extension the holder asks for until it resumes, so its lease ends as a stalled process's does, and the failover fails each held one, since the primary it went to never answers. The claimant's acknowledgement of the held event, which it claims before the failover, is lost, and the server hands that delivery back `handBackAfterMs` after the failover, shortly by default, as a new primary holding it idle past its lease does at the claimant's next read cycle. The replica holds each delivery at the count the holder saw until the failover, after which it holds none pending. */
function controlsOn(
	server: FakeServer,
	{
		handBackAfterMs = RECLAIM_AFTER_FAILOVER_MS,
	}: { readonly handBackAfterMs?: number } = {},
): FailoverControls {
	const held: FakeDeliveredMessage[] = [];
	const releases: (() => void)[] = [];
	const holderCounts = new Map<string, number>();
	const lost: DeliveredMessage[] = [];
	let failedOver = false;

	return {
		topic: TOPIC.name,
		leaseMs: LEASE_MS,
		settleWithinMs: LEASE_MS + 2_000,
		runOnForMs: 100,
		storedEvents: new ServerStoredEvents(server),
		positions: serverBroadcastPositions(server),
		broker: (role) => (instance) => {
			const broker = server.connect(instance);
			if (role === "claimant")
				return tappedBroker(broker, {
					delivered: (_sub, message) =>
						!failedOver &&
						message.deliveryCount > 1 &&
						keyOf(message) === "held"
							? withLostAcknowledgement(message, lost)
							: message,
				});

			return tappedBroker(broker, {
				delivered: (_sub, message) => {
					if (message instanceof FakeDeliveredMessage) {
						held.push(message);
						holderCounts.set(message.id, message.deliveryCount);
					}
					return message;
				},
			});
		},
		stopReplication: async () => {},
		deliveryCountOnReplica: async ({ messageId }) =>
			failedOver ? 0 : (holderCounts.get(messageId) ?? 0),
		settledOnReplica: async () => [],
		stallHolder: async () => {
			for (const message of held) releases.push(message.holdExtensionReplies());
		},
		resumeHolder: async () => {
			for (const release of releases.splice(0)) release();
		},
		failover: async () => {
			failedOver = true;
			for (const message of held)
				message.failExtensionsWith(new SettlementUnconfirmedError());
			for (const message of lost.splice(0)) void message.nack(handBackAfterMs);
		},
	};
}

/** The controls with the id of each message delivered to the holder kept in `ids`. */
function keepingHolderDeliveries(
	controls: FailoverControls,
	ids: string[],
): FailoverControls {
	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);
			if (role === "claimant") return broker;

			return tappedBroker(broker, {
				delivered: (_sub, message) => {
					ids.push(message.id);
					return message;
				},
			});
		},
	};
}

/** The controls with each emit published once the failover is over going through `publish`, which gets a call to the broker's own publish. */
function publishingAfterFailover(
	controls: FailoverControls,
	publish: (stored: () => Promise<void>, eventId: EventId) => Promise<void>,
): FailoverControls {
	let failedOver = false;

	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);
			const own = broker.publish.bind(broker);
			broker.publish = async (topic, body, eventId) => {
				const stored = () => own(topic, body, eventId);
				return failedOver ? publish(stored, eventId) : stored();
			};
			return broker;
		},
		failover: async () => {
			await controls.failover();
			failedOver = true;
		},
	};
}

/** The controls with each extension the holder asks for while stalled answered "fenced" once it resumes, as a primary that took the delivery over answers a command the stall held. */
function answeringStalledExtensionsFenced(
	controls: FailoverControls,
): FailoverControls {
	const resumed = Promise.withResolvers<void>();
	let stalled = false;

	return {
		...controls,
		broker: (role) => (instance) => {
			const broker = controls.broker(role)(instance);
			if (role === "claimant") return broker;

			return tappedBroker(broker, {
				delivered: (_sub, message) =>
					overriding(message, {
						extend: async () => {
							if (!stalled) return message.extend();

							await resumed.promise;
							return "fenced";
						},
					}),
			});
		},
		stallHolder: async () => {
			stalled = true;
			await controls.stallHolder();
		},
		resumeHolder: async () => {
			await controls.resumeHolder();
			resumed.resolve();
		},
	};
}

describe.concurrent(failoverScenario, () => {
	it("reports the held delivery run by both holders, what the holder's extensions found after the failover, its acknowledgement and its hand-backs", async () => {
		const evidence = await failoverScenario(
			controlsOn(new FakeServer({ clock: new SystemClock() })),
		);

		expect(evidence).toEqual({
			held: { deliveries: 3, effects: 1, parking: 0 },
			extensionsAfterFailover: ["fenced"],
			holderAcknowledgements: 1,
			holderHandBacks: 0,
			repeatedAfterSettling: [],
			storedAfterFailover: expect.any(Number),
		});
	}, 20_000);

	it("resumes the holder only once the broker delivers the held event again after the failover", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
		let failedOver = false;
		let deliveredAgain = 0;
		let deliveredAgainBeforeResume = 0;

		await failoverScenario({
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
		});

		expect(deliveredAgainBeforeResume).toBe(1);
	}, 20_000);

	it("reports an extension the holder asked for while stalled once it is answered after the resume", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));

		const evidence = await failoverScenario(
			answeringStalledExtensionsFenced(controls),
		);

		expect(evidence.extensionsAfterFailover).toEqual(["fenced"]);
	}, 20_000);

	it("reports a key delivered again that the replica held settled", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
		const delivered: string[] = [];

		const evidence = await failoverScenario({
			...keepingHolderDeliveries(controls, delivered),
			settledOnReplica: async () => [...delivered],
		});

		expect(evidence.repeatedAfterSettling).toEqual(["held"]);
	}, 20_000);

	it("reports a key delivered twice that the replica held settled", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
		const handedBack = Promise.withResolvers<DeliveredMessage>();

		const evidence = await failoverScenario({
			...controls,
			broker: (role) => (instance) => {
				const broker = controls.broker(role)(instance);
				if (role === "holder") return broker;

				return tappedBroker(broker, {
					delivered: (sub, message) => {
						if (sub.name !== "receipt" || keyOf(message) !== "e0")
							return message;
						if (message.deliveryCount > 1) return message;

						handedBack.resolve(message);
						return overriding(message, {
							ack: async () => {
								await message.nack(0);
							},
						});
					},
				});
			},
			settledOnReplica: async (destination) =>
				destination.subscription === "receipt"
					? [(await handedBack.promise).id]
					: [],
		});

		expect(evidence.repeatedAfterSettling).toEqual(["e0"]);
	}, 20_000);

	it("reports no key delivered again only to a destination other than the one that held it settled", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
		const delivered: string[] = [];

		const evidence = await failoverScenario({
			...keepingHolderDeliveries(controls, delivered),
			settledOnReplica: async (destination) =>
				destination.subscription === "cache" ? [...delivered] : [],
		});

		expect(evidence.repeatedAfterSettling).toEqual([]);
	}, 20_000);

	it("reads stored events only once the failover is over", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
		const reads: string[] = [];
		let cut = false;

		await failoverScenario({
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
		});

		expect(new Set(reads)).toEqual(new Set(["after it"]));
	}, 20_000);

	it("checks the claimant's broadcast position only once it has gone on for the given time after the failover", async () => {
		const clock = new SystemClock();
		const controls = controlsOn(new FakeServer({ clock }));
		let failedOverAt = 0;
		let checkedAt = 0;

		await failoverScenario({
			...controls,
			runOnForMs: RUN_ON_MS,
			positions: {
				has: async (position) => {
					checkedAt = clock.monotonicNow();
					return controls.positions.has(position);
				},
			},
			failover: async () => {
				await controls.failover();
				failedOverAt = clock.monotonicNow();
			},
		});

		expect(checkedAt - failedOverAt).toBeGreaterThanOrEqual(RUN_ON_MS);
	}, 30_000);

	it("observes the claimant's broadcast positions while it goes on after the failover", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
		let failedOver = false;
		let observedAfterFailover = 0;

		await failoverScenario({
			...controls,
			runOnForMs: RUN_ON_MS,
			broker: (role) => (instance) => {
				const broker = tappedBroker(controls.broker(role)(instance), {
					delivered: (_sub, message) => message,
				});
				const observe = broker.retention.observePositions.bind(
					broker.retention,
				);
				broker.retention.observePositions = async (topic) => {
					if (failedOver && role === "claimant") observedAfterFailover += 1;
					return observe(topic);
				};
				return broker;
			},
			failover: async () => {
				await controls.failover();
				failedOver = true;
			},
		});

		expect(observedAfterFailover).toBeGreaterThan(0);
	}, 30_000);

	it("counts an emit a read found stored after the failover", async () => {
		const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));

		const evidence = await failoverScenario({
			...publishingAfterFailover(controls, async (stored, eventId) => {
				await stored();
				throw new PublishUnknownError("deadline", eventId);
			}),
			storedEvents: { has: async () => true },
		});

		expect(evidence.storedAfterFailover).toBeGreaterThan(0);
	}, 20_000);

	describe("when the new primary delivers the held event again only after a lease", () => {
		it("fails the run", async () => {
			const failure = await rejectionOf(
				failoverScenario(
					controlsOn(new FakeServer({ clock: new SystemClock() }), {
						handBackAfterMs: LEASE_MS + 500,
					}),
				),
			);

			expect(failure).toEqual(
				anError(ConditionUnmetError, { withinMs: LEASE_MS }),
			);
		}, 20_000);
	});

	describe("when an emit after the failover is confirmed but never stored", () => {
		it("fails the run with the events never handled", async () => {
			const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));

			const failure = await rejectionOf(
				failoverScenario(publishingAfterFailover(controls, async () => {})),
			);

			expect(failure).toEqual(anError(LostEventsError));
		}, 20_000);
	});

	describe("when the broker refuses every emit after the failover", () => {
		it("reports none stored after it", async () => {
			const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));

			const evidence = await failoverScenario(
				publishingAfterFailover(controls, async (_stored, eventId) => {
					throw new PublishRefusedError("unavailable", eventId);
				}),
			);

			expect(evidence.storedAfterFailover).toBe(0);
		}, 20_000);
	});

	describe("when the read that settles an unknown emit fails", () => {
		it("fails the run with that failure", async () => {
			const unread = new Error(
				"the new primary did not answer the read of an event it lacks",
			);
			const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));

			const failure = await rejectionOf(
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
			);

			expect(failure).toEqual(
				anError(AggregateError, {
					errors: expect.arrayContaining([
						anError(AggregateError, {
							errors: expect.arrayContaining([unread]),
						}),
					]),
				}),
			);
		}, 20_000);
	});

	describe("when the holder's acknowledgement fails", () => {
		it("fails the run without counting it", async () => {
			const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));

			const failure = await rejectionOf(
				failoverScenario({
					...controls,
					broker: (role) => (instance) => {
						const broker = controls.broker(role)(instance);
						if (role === "claimant") return broker;

						return tappedBroker(broker, {
							delivered: (_sub, message) =>
								overriding(message, {
									ack: async () => {
										throw new SettlementUnconfirmedError();
									},
								}),
						});
					},
				}),
			);

			expect(failure).toEqual(anError(ConditionUnmetError));
		}, 20_000);
	});

	describe("when its settle bound does not exceed the lease", () => {
		it("refuses to run", async () => {
			let stops = 0;

			const refusal = await rejectionOf(
				failoverScenario({
					...controlsOn(new FakeServer({ clock: new SystemClock() })),
					settleWithinMs: LEASE_MS,
					stopReplication: async () => {
						stops += 1;
					},
				}),
			);

			expect([refusal, stops]).toEqual([expect.any(RangeError), 0]);
		});
	});

	describe("when the replica does not hold the held event at the holder's count", () => {
		it("fails the run before the failover", async () => {
			let failovers = 0;

			const failure = await rejectionOf(
				failoverScenario({
					...controlsOn(new FakeServer({ clock: new SystemClock() })),
					deliveryCountOnReplica: async () => 0,
					failover: async () => {
						failovers += 1;
					},
				}),
			);

			expect([failure, failovers]).toEqual([
				anError(UnreplicatedDeliveryError, { deliveryCount: 1, onReplica: 0 }),
				0,
			]);
		}, 20_000);
	});

	describe("when the replica takes the claimant's claim of the held event", () => {
		it("fails the run before the failover", async () => {
			const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
			let claimed = false;
			let failovers = 0;

			const failure = await rejectionOf(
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
			);

			expect([failure, failovers]).toEqual([
				anError(UnreplicatedDeliveryError, { deliveryCount: 1, onReplica: 2 }),
				0,
			]);
		}, 20_000);
	});

	describe("when the failover fails while the holder is stalled", () => {
		it("resumes the holder before stopping it", async () => {
			const controls = controlsOn(new FakeServer({ clock: new SystemClock() }));
			const refused = new Error("the replica refused the promotion");
			let resumes = 0;

			const failure = await rejectionOf(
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
			);

			expect([failure, resumes]).toEqual([refused, 1]);
		}, 20_000);
	});

	describe("when the new primary lacks an emit confirmed before the failover", () => {
		it("fails the run with that emit", async () => {
			const failure = await rejectionOf(
				failoverScenario({
					...controlsOn(new FakeServer({ clock: new SystemClock() })),
					storedEvents: { has: async () => false },
				}),
			);

			expect(failure).toEqual(
				anError(LostConfirmedEmitsError, {
					keys: expect.arrayContaining(["e0"]),
				}),
			);
		}, 20_000);
	});

	describe("when the broker no longer holds the claimant's broadcast position", () => {
		it("fails the run with that position", async () => {
			const failure = await rejectionOf(
				failoverScenario({
					...controlsOn(new FakeServer({ clock: new SystemClock() })),
					positions: { has: async () => false },
				}),
			);

			expect(failure).toEqual(
				anError(LostBroadcastPositionError, {
					position: expect.objectContaining({
						subscription: expect.objectContaining({ name: "cache" }),
					}),
				}),
			);
		}, 20_000);
	});
});
