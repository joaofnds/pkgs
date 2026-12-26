import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import {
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
import { broadcastThresholdMs } from "@joaofnds/flume/adapter";
import { PermissionViolationError } from "@nats-io/transport-node";

import { natsBroker } from "../src/index";
import { NatsBroker } from "../src/nats-broker";
import { topicStreamName } from "../src/nats-names";
import { brokerUrl } from "./broker-url";
import { asUser } from "./support/as-user";
import { INACTIVITY_CHECKED_WITHIN_MS } from "./support/inactivity-check";
import { JetStreamInspector } from "./support/jetstream-inspector";
import {
	pendingIn,
	positionsIn,
	storedEventsIn,
} from "./support/jetstream-reads";
import { ReloadableNats } from "./support/reloadable-nats";

const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = 5_000;
const CONFIRM_AGAIN_WITHIN_MS = 15_000;
const BLIP_MS = 2_000;
const LEASE_KEEPING_POSITIONS_MS = 15_000;
const HALF_OPEN_CLOSED_WITHIN_MS = 30_000;
const REDIAL_MS = 1_000;
const POSITION_REMOVED_WITHIN_MS =
	broadcastThresholdMs(LEASE_MS) + INACTIVITY_CHECKED_WITHIN_MS;

describe(NatsBroker, () => {
	describe.concurrent("under the fault scenarios", () => {
		let inspector: JetStreamInspector;

		beforeAll(async () => {
			inspector = await JetStreamInspector.connect();
		});

		afterAll(() => inspector.close());

		const storedEvents = storedEventsIn((read) => read(inspector.manager));
		const pending = pendingIn((read) => read(inspector.manager));
		const positions = positionsIn((read) => read(inspector.manager));

		it.each([
			{
				handling: "with no handler interrupted",
				interruptBeforeAck: false,
				interrupted: 0,
			},
			{
				handling: "with a handler interrupted before its acknowledgement",
				interruptBeforeAck: true,
				interrupted: 1,
			},
		])(
			"reports each event settled once across a cut and a restart, $handling",
			async ({ interruptBeforeAck, interrupted }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const servers = { initial: proxy.url, restart: brokerUrl() };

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
							servers: [servers[phase]],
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

		it("takes every confirmed emit to its effect across a blip, reporting the broker disconnected and back", async () => {
			using proxy = await FaultProxy.start(brokerUrl());

			const evidence = await faultUnderLoadScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				deliverWithinMs: LEASE_MS + 15_000,
				confirmAgainWithinMs: CONFIRM_AGAIN_WITHIN_MS,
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

		it("closes a half-open connection and dials again within two missed pings and takes every confirmed emit to its effect", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => {
				dials += 1;
			});

			const evidence = await faultUnderLoadScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_KEEPING_POSITIONS_MS,
				deliverWithinMs: LEASE_KEEPING_POSITIONS_MS + 15_000,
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

		it("takes every confirmed emit to its effect after its connections hang", async () => {
			using proxy = await FaultProxy.start(brokerUrl());

			const evidence = await faultUnderLoadScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_KEEPING_POSITIONS_MS,
				deliverWithinMs: LEASE_KEEPING_POSITIONS_MS + 15_000,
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

		it("hands a delivery kept past its lease by a paused holder to another instance, and the holder finds it fenced and acknowledges it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const servers = { paused: proxy.url, other: brokerUrl() };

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
						servers: [servers[role]],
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
			const servers = { paused: proxy.url, other: brokerUrl() };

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
						servers: [servers[role]],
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
			await using reader = await JetStreamInspector.connect({
				servers: server.url,
				authenticator: asUser(ReloadableNats.sharedUser),
			});
			const topics = {
				revoked: `orders.${random.id()}`,
				kept: `invoices.${random.id()}`,
			};

			const evidence = await revokedSubscriptionScenario({
				clock: systemClock,
				random,
				topics,
				settleWithinMs: 15_000,
				storedEvents: storedEventsIn((read) => read(reader.manager)),
				pending: pendingIn((read) => read(reader.manager)),
				broker: natsBroker({
					servers: [server.url],
					replicas: 1,
					authenticator: asUser(ReloadableNats.runtimeUser),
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
						reason: "permission",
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
				deleteTopology: async () => {
					await inspector.manager.streams.delete(
						topicStreamName(new Topic(topic)),
					);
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
});
