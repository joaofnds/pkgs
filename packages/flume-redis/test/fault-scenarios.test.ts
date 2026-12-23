import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	broadcastThresholdMs,
	SystemClock,
	SystemRandom,
	Topic,
	TopologyLostError,
} from "@joaofnds/flume";
import { sweepPeriodMs } from "@joaofnds/flume/testing";
import {
	deletedTopologyScenario,
	deliveryEvidenceScenario,
	elapsed,
	FaultProxy,
	faultUnderLoadScenario,
	HalfOpenRedisConnections,
	PAUSED_BROADCAST_TOPIC_AGE_MS,
	pausedBroadcastScenario,
	pausedHolderScenario,
	pollUntil,
	revokedSubscriptionScenario,
	severInFlight,
} from "@joaofnds/flume-test-support";
import { SimpleError } from "redis";
import { RedisBroker, redisBroker } from "../src/redis-broker";
import {
	READ_SOCKET_TIMEOUT_MS,
	SOCKET_TIMEOUT_MS,
} from "../src/redis-connection";
import { topicStreamKey } from "../src/redis-keys";
import { CHECK_INTERVAL_MS } from "../src/redis-liveness";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { brokerUrl } from "./broker-url";
import { InspectedServer } from "./support/inspected-server";
import { pendingIn, positionsIn, storedEventsIn } from "./support/redis-reads";
import { SlowEmits } from "./support/slow-emits";

const systemClock = new SystemClock();
const random = new SystemRandom();
const LEASE_MS = 5_000;
const BLIP_MS = 2_000;
const REDIAL_MS = 1_000;
const POSITION_REMOVED_WITHIN_MS =
	broadcastThresholdMs(LEASE_MS) +
	4 * sweepPeriodMs(PAUSED_BROADCAST_TOPIC_AGE_MS);

describe(RedisBroker, () => {
	describe.concurrent("under the fault scenarios", () => {
		let server: InspectedServer;

		beforeAll(async () => {
			server = await InspectedServer.connect();
		});

		afterAll(() => server.disconnect());

		const storedEvents = storedEventsIn((read) => read(server.client));
		const pending = pendingIn((read) => read(server.client));
		const positions = positionsIn((read) => read(server.client));

		it.each([
			{ interruptBeforeAck: false, interrupted: 0 },
			{ interruptBeforeAck: true, interrupted: 1 },
		])(
			"reports each event settled once across a cut and a restart, interrupting a handler: $interruptBeforeAck",
			async ({ interruptBeforeAck, interrupted }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const urls = { initial: proxy.url, restart: brokerUrl() };

				const evidence = await deliveryEvidenceScenario({
					clock: systemClock,
					random,
					topic: `orders.${random.id()}`,
					leaseMs: LEASE_MS,
					settleWithinMs: LEASE_MS + 10_000,
					interruptBeforeAck,
					storedEvents,
					pending,
					broker: (phase) => redisBroker({ url: urls[phase] }),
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
				broker: redisBroker({ url: proxy.url }),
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

		it.each([
			{
				role: "reading",
				named: (name: string) =>
					name.includes(":read:") && name.endsWith(":receipt"),
				socketTimeoutMs: READ_SOCKET_TIMEOUT_MS,
			},
			{
				role: "publishing",
				named: (name: string) => name.endsWith(":publish"),
				socketTimeoutMs: SOCKET_TIMEOUT_MS,
			},
			{
				role: "control",
				named: (name: string) => name.endsWith(":control"),
				socketTimeoutMs: SOCKET_TIMEOUT_MS,
			},
			{
				role: "transaction",
				named: (name: string) => name.endsWith(":transaction"),
				socketTimeoutMs: SOCKET_TIMEOUT_MS,
			},
		])(
			"closes a half-open $role connection and dials again within its socket timeout and takes every confirmed emit to its effect once",
			async ({ named, socketTimeoutMs }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const halfOpen = new HalfOpenRedisConnections();
				proxy.filterConnections(() => halfOpen.filter());

				const evidence = await faultUnderLoadScenario({
					clock: systemClock,
					random,
					topic: `orders.${random.id()}`,
					leaseMs: LEASE_MS,
					deliverWithinMs: LEASE_MS + 15_000,
					confirmAgainWithinMs: READ_SOCKET_TIMEOUT_MS + 10_000,
					broker: redisBroker({ url: proxy.url }),
					storedEvents,
					pending,
					positions,
					fault: async () => {
						const name = halfOpen.silence(named);
						const silenced = await server.connections.idsNamed(name);
						await pollUntil(
							`${name} is closed and dialled again`,
							async () => {
								const ids = await server.connections.idsNamed(name);
								return (
									ids.length > 0 && ids.every((id) => !silenced.includes(id))
								);
							},
							socketTimeoutMs + CHECK_INTERVAL_MS + REDIAL_MS,
							systemClock,
						);
					},
				});

				expect(evidence.effects).toBeGreaterThanOrEqual(
					evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
				);
			},
			90_000,
		);

		it.each([
			{ role: "publishing", suffix: ":publish", maxEntries: undefined },
			{ role: "control", suffix: ":control", maxEntries: 1_000_000 },
		])(
			"dials a half-open $role connection again within its socket timeout while emits write to it, reporting the outage and the return",
			async ({ suffix, maxEntries }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const halfOpen = new HalfOpenRedisConnections();
				proxy.filterConnections(() => halfOpen.filter());
				const probe = new RecordingBrokerProbe();
				const topic = `orders.${random.id()}`;
				await using emits = await SlowEmits.start({
					clock: systemClock,
					topic,
					maxEntries,
					broker: redisBroker({ url: proxy.url, probe }),
				});
				const name = halfOpen.silence((named) => named.endsWith(suffix));
				const silenced = await server.connections.idsNamed(name);

				await pollUntil(
					`${name} is dialled again`,
					async () => {
						const ids = await server.connections.idsNamed(name);
						return ids.length > 0 && ids.every((id) => !silenced.includes(id));
					},
					SOCKET_TIMEOUT_MS + CHECK_INTERVAL_MS + REDIAL_MS,
					systemClock,
				);
				await pollUntil(
					"an emit is confirmed again",
					() => emits.confirmedLast,
					REDIAL_MS,
					systemClock,
				);

				expect(probe.connectionEvents).toEqual([
					"connected",
					"disconnected",
					"reconnected",
				]);
			},
			60_000,
		);

		it("dials again on every socket timeout while its handshakes go unanswered, then takes every confirmed emit to its effect once", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => {
				dials += 1;
			});

			const evidence = await faultUnderLoadScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				deliverWithinMs: LEASE_MS + 20_000,
				confirmAgainWithinMs: READ_SOCKET_TIMEOUT_MS + 5_000,
				broker: redisBroker({ url: proxy.url }),
				storedEvents,
				pending,
				positions,
				fault: async (requests) => {
					const connections = proxy.activeConnections;
					const dialsBefore = dials;
					proxy.holdNew();
					await severInFlight({ proxy, requests, clock: systemClock });
					await pollUntil(
						"every connection dials again after its socket timeout",
						() => dials - dialsBefore >= 2 * connections,
						READ_SOCKET_TIMEOUT_MS + 2 * REDIAL_MS,
						systemClock,
					);
					proxy.acceptNew();
				},
			});

			expect(evidence.effects).toBeGreaterThanOrEqual(
				evidence.confirmedBeforeFault + evidence.confirmedAfterFault,
			);
		}, 90_000);

		it("gives a paused holder's delivery to another instance past the lease, and the fenced holder stops extending it and acknowledges it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const urls = { paused: proxy.url, other: brokerUrl() };

			const evidence = await pausedHolderScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				settleWithinMs: LEASE_MS + 15_000,
				storedEvents,
				pending,
				broker: (role) => redisBroker({ url: urls[role] }),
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
			const urls = { paused: proxy.url, other: brokerUrl() };

			const evidence = await pausedBroadcastScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				removedWithinMs: POSITION_REMOVED_WITHIN_MS,
				settleWithinMs: 15_000,
				storedEvents,
				positions,
				broker: (role) => redisBroker({ url: urls[role] }),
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

		it("ends only the subscription whose topic's keys its user may no longer use, with the server's refusal, while the other takes events", async () => {
			await using user = await server.unrestrictedUser();
			const topics = {
				revoked: `orders.${random.id()}`,
				kept: `invoices.${random.id()}`,
			};

			const evidence = await revokedSubscriptionScenario({
				clock: systemClock,
				random,
				topics,
				settleWithinMs: 15_000,
				storedEvents,
				pending,
				broker: redisBroker({ url: user.url }),
				revoke: async () => {
					await server.client.aclSetUser(user.name, [
						"resetkeys",
						`~flume:{${topics.kept}}:*`,
					]);
				},
			});

			expect(evidence).toEqual({
				revoked: {
					state: {
						status: "terminal",
						reason: "failed",
						cause: expect.objectContaining({
							constructor: SimpleError,
							message: expect.stringMatching(/^NOPERM /),
						}),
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

		it("ends the subscription as lost with a gap of unknown size once its topic's stream and group are deleted outside flume", async () => {
			const topic = `orders.${random.id()}`;

			const evidence = await deletedTopologyScenario({
				clock: systemClock,
				random,
				topic,
				settleWithinMs: 15_000,
				storedEvents,
				broker: redisBroker({ url: brokerUrl() }),
				deleteTopology: async () => {
					await server.client.del(topicStreamKey(new Topic(topic)));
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
