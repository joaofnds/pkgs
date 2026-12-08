import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	SystemClock,
	SystemRandom,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import { Envelope } from "@joaofnds/flume/testing";
import {
	BroadcastPositions,
	deletedTopologyScenario,
	deliveryEvidenceScenario,
	FaultProxy,
	faultUnderLoadScenario,
	pausedBroadcastScenario,
	pausedHolderScenario,
	pollUntil,
	revokedSubscriptionScenario,
	StoredEvents,
} from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	PermissionViolationError,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { instancePositionName, topicStreamName } from "../src/nats-names";
import { brokerUrl } from "./broker-url";
import { ReloadableNats } from "./support/reloadable-nats";

const random = new SystemRandom();
const LEASE_MS = 5_000;
/** The client gives up a dial that never answers after its default 20 s connect timeout, and only then dials again. */
const CONFIRM_AGAIN_WITHIN_MS = 30_000;
const BLIP_MS = 2_000;
/** Keeps the broadcast threshold, three leases, past an outage as long as the client's connect timeout or its half-open bound, so the live instance's broadcast position stays. */
const OUTAGE_LEASE_MS = 15_000;
/** A ping every 10 s with two left unanswered closes a half-open connection within about 30 s (doc-79 Connections and reconnection). */
const HALF_OPEN_CLOSED_WITHIN_MS = 30_000;
/** The longest the client takes to dial again once it closes the connection, the first reconnect delay included. */
const REDIAL_MS = 1_000;
/** The server removes a paused instance's broadcast position after the threshold, three leases, at its next inactivity check, which ran within 12 s of the threshold in probes. */
const POSITION_REMOVED_WITHIN_MS = 3 * LEASE_MS + 20_000;

/** Reads a topic's stream apart from flume. */
function storedEventsIn(manager: () => JetStreamManager): StoredEvents {
	return {
		has: async ({ topic, eventId }) => {
			const stream = topicStreamName(new Topic(topic));
			const { state } = await manager().streams.info(stream);
			for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
				const stored = await manager().streams.getMessage(stream, { seq });
				if (stored && Envelope.parse(stored.data).id.value === eventId)
					return true;
			}
			return false;
		},
	};
}

/** Reads the topic's stream's consumers apart from flume. */
function positionsIn(manager: () => JetStreamManager): BroadcastPositions {
	return {
		has: async (position) => {
			const stream = topicStreamName(position.subscription.topic);
			for await (const { name } of manager().consumers.list(stream))
				if (name === instancePositionName(position)) return true;
			return false;
		},
	};
}

function elapsed(ms: number): Promise<void> {
	const done = Promise.withResolvers<void>();
	new SystemClock().after(ms, done.resolve);
	return done.promise;
}

describe("NatsBroker under the fault scenarios", () => {
	let inspector: NatsConnection;
	let manager: JetStreamManager;

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterAll(() => inspector.close());

	const storedEvents = storedEventsIn(() => manager);
	const positions = positionsIn(() => manager);

	it.each([
		{ interruptBeforeAck: false, interrupted: 0 },
		{ interruptBeforeAck: true, interrupted: 1 },
	])(
		"reports each event settled once across a cut and a restart, interrupting a handler: $interruptBeforeAck",
		async ({ interruptBeforeAck, interrupted }) => {
			using proxy = await FaultProxy.start(brokerUrl());

			const evidence = await deliveryEvidenceScenario({
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				settleWithinMs: LEASE_MS + 10_000,
				interruptBeforeAck,
				storedEvents,
				positions,
				broker: (phase) =>
					natsBroker({
						servers: [phase === "initial" ? proxy.url : brokerUrl()],
						replicas: 1,
					}),
				cut: async () => {
					proxy.refuseNew();
					proxy.sever();
				},
			});

			expect(evidence).toEqual({
				normal: { deliveries: 1, effects: 1, parking: 0 },
				parked: { deliveries: 1, effects: 0, parking: 1 },
				interrupted: {
					deliveries: 2 * interrupted,
					effects: interrupted,
					parking: 0,
				},
			});
		},
		60_000,
	);

	it("takes every confirmed emit to its effect once across a blip, reporting the broker disconnected and back", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await faultUnderLoadScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 15_000,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			fault: async () => {
				proxy.refuseNew();
				proxy.sever();
				await elapsed(BLIP_MS);
				proxy.acceptNew();
			},
		});

		expect({
			connectedStates: evidence.connectedStates,
			everyConfirmedEmitTookEffect:
				evidence.effects >=
				evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		}).toEqual({
			connectedStates: [true, false, true],
			everyConfirmedEmitTookEffect: true,
		});
	}, 60_000);

	it("dials a half-open connection again within two missed pings and takes every confirmed emit to its effect once", async () => {
		let dials = 0;
		using proxy = await FaultProxy.start(brokerUrl(), () => {
			dials += 1;
		});

		const evidence = await faultUnderLoadScenario({
			topic: `orders.${random.id()}`,
			leaseMs: OUTAGE_LEASE_MS,
			deliverWithinMs: OUTAGE_LEASE_MS + 15_000,
			confirmAgainWithinMs: HALF_OPEN_CLOSED_WITHIN_MS + 10_000,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			fault: async () => {
				const dialsBefore = dials;
				proxy.silence();
				await pollUntil(
					"the broker dials again",
					() => dials > dialsBefore,
					HALF_OPEN_CLOSED_WITHIN_MS + REDIAL_MS,
				);
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);

	it("takes every confirmed emit to its effect once after its connections hang", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await faultUnderLoadScenario({
			topic: `orders.${random.id()}`,
			leaseMs: OUTAGE_LEASE_MS,
			deliverWithinMs: OUTAGE_LEASE_MS + 15_000,
			confirmAgainWithinMs: CONFIRM_AGAIN_WITHIN_MS,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			fault: async () => {
				proxy.holdNew();
				proxy.sever();
				await pollUntil(
					"the broker dials the peer that never answers",
					() => proxy.connectionsHeld > 0,
					10_000,
				);
				proxy.acceptNew();
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);

	it("hands a delivery its holder kept while paused past the lease to another instance, and the holder finds it fenced", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await pausedHolderScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			settleWithinMs: LEASE_MS + 15_000,
			storedEvents,
			positions,
			broker: (role) =>
				natsBroker({
					servers: [role === "paused" ? proxy.url : brokerUrl()],
					replicas: 1,
				}),
			pause: async () => proxy.stall(),
			resume: async () => proxy.resume(),
		});

		expect(evidence).toEqual({
			held: { deliveries: 2, effects: 1, parking: 0 },
			extensions: expect.arrayContaining(["fenced"]),
			acknowledgements: 1,
		});
	}, 90_000);

	it("recreates a broadcast position removed while its instance was paused, reports the gap, and delivers to it again", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await pausedBroadcastScenario({
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			removedWithinMs: POSITION_REMOVED_WITHIN_MS,
			settleWithinMs: 15_000,
			storedEvents,
			positions,
			broker: (role) =>
				natsBroker({
					servers: [role === "paused" ? proxy.url : brokerUrl()],
					replicas: 1,
				}),
			pause: async () => proxy.stall(),
			resume: async () => proxy.resume(),
		});

		expect(evidence).toEqual({
			unknownGaps: 1,
			before: {
				paused: { deliveries: 1, effects: 1, parking: 0 },
				other: { deliveries: 1, effects: 1, parking: 0 },
			},
			after: {
				paused: { deliveries: 1, effects: 1, parking: 0 },
				other: { deliveries: 1, effects: 1, parking: 0 },
			},
		});
	}, 120_000);

	it("ends only the subscription the server stops letting pull, with the server's refusal, and the other keeps taking events", async () => {
		await using server = await ReloadableNats.start();
		const reader = await connect({
			servers: server.url,
			user: ReloadableNats.sharedUser,
			pass: ReloadableNats.sharedUser,
		});
		const readerManager = await jetstreamManager(reader);
		const topics = {
			revoked: `orders.${random.id()}`,
			kept: `invoices.${random.id()}`,
		};

		try {
			const evidence = await revokedSubscriptionScenario({
				topics,
				settleWithinMs: 15_000,
				storedEvents: storedEventsIn(() => readerManager),
				positions: positionsIn(() => readerManager),
				broker: natsBroker({
					servers: [server.url],
					replicas: 1,
					authenticator: usernamePasswordAuthenticator(
						ReloadableNats.runtimeUser,
						ReloadableNats.runtimeUser,
					),
				}),
				revoke: () =>
					server.deny(
						`$JS.API.CONSUMER.MSG.NEXT.${topicStreamName(new Topic(topics.revoked))}.>`,
						"publish",
					),
			});

			expect(evidence).toEqual({
				revoked: {
					state: {
						status: "terminal",
						reason: "failed",
						cause: expect.any(PermissionViolationError),
					},
					before: { deliveries: 1, effects: 1, parking: 0 },
				},
				kept: {
					state: { status: "running" },
					before: { deliveries: 1, effects: 1, parking: 0 },
					after: { deliveries: 1, effects: 1, parking: 0 },
				},
			});
		} finally {
			await reader.close();
		}
	}, 60_000);

	it("ends the subscription as lost with a gap of unknown size once its topic's stream and consumer are deleted outside flume", async () => {
		const evidence = await deletedTopologyScenario({
			topics: {
				deleted: `orders.${random.id()}`,
				kept: `invoices.${random.id()}`,
			},
			settleWithinMs: 15_000,
			storedEvents,
			positions,
			broker: natsBroker({ servers: [brokerUrl()], replicas: 1 }),
			/** A stream's consumers live in it, so deleting the stream deletes the consumer too. */
			deleteTopology: async (topic) => {
				await manager.streams.delete(topicStreamName(new Topic(topic)));
			},
		});

		expect(evidence).toEqual({
			state: {
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			},
			unknownGaps: 1,
			before: { deliveries: 1, effects: 1, parking: 0 },
		});
	}, 60_000);
});
