import { describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import {
	failoverScenario,
	pollUntil,
	untilStored,
} from "@joaofnds/flume-test-support";
import { RedisBroker, redisBroker } from "../src/redis-broker";
import { CHECK_INTERVAL_MS } from "../src/redis-liveness";
import { BillingInstances } from "./support/billing-instances";
import { EmitOutcomes } from "./support/emit-outcomes";
import { FailoverServers } from "./support/failover-servers";
import { GatedParkingHandler } from "./support/gated-parking-handler";
import { pendingIn, positionsIn, storedEventsIn } from "./support/redis-reads";
import { REFUSAL_WITHIN_MS, refusedWithin } from "./support/refused-within";
import { deliveryCountIn, settledIn } from "./support/replica-reads";

const LEASE_MS = 5_000;
const OUTAGE_ACROSS_A_GUARD_READ_MS = 2_000;
const GUARD_READS_PROMOTED_WITHIN_MS = 30_000;
const MOVES_WITHIN_MS = CHECK_INTERVAL_MS + 5_000;

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	describe.concurrent("across a failover", () => {
		it("resumes consumption on the promoted replica, which delivers the held event again and fences its paused holder", async () => {
			await using servers = await FailoverServers.start(random, systemClock);
			const holderEndpoint = await servers.endpoint();
			const claimantEndpoint = await servers.endpoint();
			const urls = {
				holder: holderEndpoint.url,
				claimant: claimantEndpoint.url,
			};

			const evidence = await failoverScenario({
				clock: systemClock,
				random,
				topic: `orders.${random.id()}`,
				leaseMs: LEASE_MS,
				settleWithinMs: LEASE_MS + 15_000,
				storedEvents: storedEventsIn((read) => read(servers.replica)),
				pending: pendingIn((read) => read(servers.replica)),
				positions: positionsIn((read) => read(servers.replica)),
				broker: (role) =>
					redisBroker({
						url: urls[role],
						confirm: { replicas: 1 },
					}),
				stopReplication: async () => {
					await servers.replica.sendCommand(["REPLICAOF", "127.0.0.1", "1"]);
				},
				deliveryCountOnReplica: deliveryCountIn((read) =>
					read(servers.replica),
				),
				settledOnReplica: settledIn((read) => read(servers.replica)),
				stallHolder: async () => holderEndpoint.stall(),
				resumeHolder: async () => holderEndpoint.resume(),
				failover: () => servers.failOver({ outageMs: 0 }),
			});

			expect({
				...evidence,
				storedAfterFailover: evidence.storedAfterFailover > 0,
			}).toEqual({
				held: { deliveries: 3, effects: 1, parking: 0 },
				extensionsAfterFailover: ["fenced"],
				holderAcknowledgements: 1,
				holderHandBacks: 0,
				storedAfterFailover: true,
			});
		}, 180_000);

		it("refuses every emit for memory across the failover", async () => {
			await using servers = await FailoverServers.start(random, systemClock);
			await using instances = new BillingInstances();
			const endpoint = await servers.endpoint();
			const topic = `orders.${random.id()}`;
			const flume = instances.onTopic(topic, { url: endpoint.url });
			await flume.start();
			await flume.emit(topic, 1);
			const promotedMaxmemory = await servers.fillMemory();
			await refusedWithin(flume, { topic, reason: "memory" }, systemClock);
			const storedBefore = await servers.storedOnReplica(topic);
			const emits = new EmitOutcomes(flume, topic);

			await Promise.all([
				servers.failOver({ outageMs: OUTAGE_ACROSS_A_GUARD_READ_MS }),
				pollUntil(
					"the instance reconnects and its guard reads the promoted replica's memory",
					async () => {
						await emits.emit();

						const { connected, memory } = flume.status();

						return connected && memory?.maxBytes === promotedMaxmemory;
					},
					GUARD_READS_PROMOTED_WITHIN_MS,
					systemClock,
				),
			]);
			await emits.emit();
			const storedWhileRefused =
				(await servers.storedOnReplica(topic)) - storedBefore;

			expect({ outcomes: emits.outcomes, storedWhileRefused }).toEqual({
				outcomes: new Set(["memory"]),
				storedWhileRefused: 0,
			});
		}, 120_000);

		it("accepts emits within a guard read of memory falling on the promoted replica", async () => {
			await using servers = await FailoverServers.start(random, systemClock);
			await using instances = new BillingInstances();
			const endpoint = await servers.endpoint();
			const topic = `orders.${random.id()}`;
			const flume = instances.onTopic(topic, { url: endpoint.url });
			await flume.start();
			const promotedMaxmemory = await servers.fillMemory();
			await servers.failOver({ outageMs: 0 });
			await pollUntil(
				"the guard reads the promoted replica's memory",
				() => flume.status().memory?.maxBytes === promotedMaxmemory,
				GUARD_READS_PROMOTED_WITHIN_MS,
				systemClock,
			);
			await refusedWithin(flume, { topic, reason: "memory" }, systemClock);

			await servers.freeMemory();
			await untilStored(
				() => flume.emit(topic, 1),
				REFUSAL_WITHIN_MS,
				systemClock,
			);

			expect(await servers.storedOnReplica(topic)).toBe(1);
		}, 120_000);

		it("parks a failing delivery on the promoted replica while it refuses emits for memory", async () => {
			await using servers = await FailoverServers.start(random, systemClock);
			await using instances = new BillingInstances();
			const endpoint = await servers.endpoint();
			const topic = `orders.${random.id()}`;
			const flumeProbe = new FakeProbe();
			const flume = instances.onTopic(
				topic,
				{ url: endpoint.url },
				{ probe: flumeProbe },
			);
			const handler = new GatedParkingHandler();
			flume.on({ topic, subscription: "charge" }, handler);
			await flume.start();
			await flume.emit(topic, "order-1");
			await handler.held;
			const promotedMaxmemory = await servers.fillMemory();
			await servers.failOver({ outageMs: 0 });
			await pollUntil(
				"the guard reads the promoted replica's memory",
				() => flume.status().memory?.maxBytes === promotedMaxmemory,
				GUARD_READS_PROMOTED_WITHIN_MS,
				systemClock,
			);
			await refusedWithin(flume, { topic, reason: "memory" }, systemClock);

			handler.fail();
			await pollUntil(
				"the order is parked",
				() => flumeProbe.parkedCalls.length > 0,
				10_000,
				systemClock,
			);

			expect(await servers.parkedOnReplica(topic, "charge")).toBe(1);
		}, 120_000);

		describe("when the primary it was connected to is demoted with its connections left open", () => {
			it("moves to the promoted replica", async () => {
				await using servers = await FailoverServers.start(random, systemClock);
				await using instances = new BillingInstances();
				const endpoint = await servers.endpoint();
				const topic = `orders.${random.id()}`;
				const flume = instances.onTopic(topic, { url: endpoint.url });
				const charge = new RecordingHandler();
				flume.on({ topic, subscription: "charge" }, charge);
				await flume.start();
				await servers.switchOver();

				await untilStored(
					() => flume.emit(topic, 1),
					MOVES_WITHIN_MS,
					systemClock,
				);
				await pollUntil(
					"the event is handled",
					() => charge.events.length > 0,
					MOVES_WITHIN_MS,
					systemClock,
				);

				expect(charge.events.map(({ payload }) => payload)).toEqual([1]);
			}, 120_000);
		});
	});
});
