import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	broadcastThresholdMs,
	SystemClock,
	SystemRandom,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import {
	deletedTopologyScenario,
	deliveryEvidenceScenario,
	elapsed,
	FaultProxy,
	faultUnderLoadScenario,
	pausedBroadcastScenario,
	pausedHolderScenario,
	pollUntil,
	revokedSubscriptionScenario,
	severInFlight,
	untilInFlight,
} from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	PermissionViolationError,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName } from "../src/nats-names";
import { brokerUrl } from "./broker-url";
import {
	pendingIn,
	positionsIn,
	storedEventsIn,
} from "./support/jetstream-reads";
import { ReloadableNats } from "./support/reloadable-nats";

const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = 5_000;
/** The client gives up a dial that never answers after 5 s, and only then dials again. */
const CONFIRM_AGAIN_WITHIN_MS = 15_000;
const BLIP_MS = 2_000;
/** Keeps the broadcast threshold, three leases, past an outage as long as the client's connect timeout or its half-open bound, so the live instance's broadcast position stays. */
const OUTAGE_LEASE_MS = 15_000;
/** A ping every 10 s with two left unanswered closes a half-open connection within about 30 s (doc-79 Connections and reconnection). */
const HALF_OPEN_CLOSED_WITHIN_MS = 30_000;
/** The longest the client takes to dial again once it closes the connection, the first reconnect delay included. */
const REDIAL_MS = 1_000;
/** The server removes a paused instance's broadcast position after the threshold, three leases, at its next inactivity check, which ran within 12 s of the threshold in probes. */
const POSITION_REMOVED_WITHIN_MS = broadcastThresholdMs(LEASE_MS) + 20_000;

describe("NatsBroker under the fault scenarios", () => {
	let inspector: NatsConnection;
	let manager: JetStreamManager;

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterAll(() => inspector.close());

	const storedEvents = storedEventsIn((read) => read(manager));
	const pending = pendingIn((read) => read(manager));
	const positions = positionsIn((read) => read(manager));

	it.each([
		{ interruptBeforeAck: false, interrupted: 0 },
		{ interruptBeforeAck: true, interrupted: 1 },
	])(
		"reports each event settled once across a cut and a restart, interrupting a handler: $interruptBeforeAck",
		async ({ interruptBeforeAck, interrupted }) => {
			using proxy = await FaultProxy.start(brokerUrl());

			const evidence = await deliveryEvidenceScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				settleWithinMs: LEASE_MS + 10_000,
				interruptBeforeAck,
				storedEvents,
				pending,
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
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			deliverWithinMs: LEASE_MS + 15_000,
			confirmAgainWithinMs: 15_000,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			pending,
			positions,
			fault: async (requests) => {
				proxy.refuseNew();
				await severInFlight({ proxy, requests, clock: systemClock });
				await elapsed(BLIP_MS, systemClock);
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

	it("closes a half-open connection and dials again within two missed pings and takes every confirmed emit to its effect once", async () => {
		let dials = 0;
		using proxy = await FaultProxy.start(brokerUrl(), () => {
			dials += 1;
		});

		const evidence = await faultUnderLoadScenario({
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: OUTAGE_LEASE_MS,
			deliverWithinMs: OUTAGE_LEASE_MS + 15_000,
			confirmAgainWithinMs: HALF_OPEN_CLOSED_WITHIN_MS + 10_000,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			pending,
			positions,
			fault: async (requests) => {
				const dialsBefore = dials;
				const connectionsBefore = proxy.activeConnections;
				proxy.silence();
				await untilInFlight(requests, systemClock);
				await pollUntil(
					"the broker closes its half-open connection and dials again",
					() =>
						dials > dialsBefore &&
						proxy.activeConnections === connectionsBefore,
					HALF_OPEN_CLOSED_WITHIN_MS + REDIAL_MS,
					systemClock,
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
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: OUTAGE_LEASE_MS,
			deliverWithinMs: OUTAGE_LEASE_MS + 15_000,
			confirmAgainWithinMs: CONFIRM_AGAIN_WITHIN_MS,
			broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
			storedEvents,
			pending,
			positions,
			fault: async (requests) => {
				proxy.holdNew();
				await severInFlight({ proxy, requests, clock: systemClock });
				await pollUntil(
					"the broker dials the peer that never answers",
					() => proxy.connectionsHeld > 0,
					10_000,
					systemClock,
				);
				proxy.acceptNew();
			},
		});

		expect(evidence.effects).toBeGreaterThanOrEqual(
			evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
		);
	}, 120_000);

	it("hands a delivery its holder kept while paused past the lease to another instance, and the holder finds it fenced, extends it no more and acknowledges it", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await pausedHolderScenario({
			clock: systemClock,
			random,
			topic: `orders.${random.id()}`,
			leaseMs: LEASE_MS,
			settleWithinMs: LEASE_MS + 15_000,
			storedEvents,
			pending,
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
			extensionsOnceFenced: ["fenced"],
			acknowledgements: 1,
			handBacks: 0,
		});
	}, 90_000);

	it("recreates a broadcast position removed while its instance was paused, reports the gap, and delivers to it again", async () => {
		using proxy = await FaultProxy.start(brokerUrl());

		const evidence = await pausedBroadcastScenario({
			clock: systemClock,
			random,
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
		await using server = await ReloadableNats.start(systemClock);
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
				clock: systemClock,
				random,
				topics,
				settleWithinMs: 15_000,
				storedEvents: storedEventsIn((read) => read(readerManager)),
				pending: pendingIn((read) => read(readerManager)),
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
		const topic = `orders.${random.id()}`;

		const evidence = await deletedTopologyScenario({
			clock: systemClock,
			random,
			topic,
			settleWithinMs: 15_000,
			storedEvents,
			broker: natsBroker({ servers: [brokerUrl()], replicas: 1 }),
			/** A stream's consumers live in it, so deleting the stream deletes the consumer too. */
			deleteTopology: async () => {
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
