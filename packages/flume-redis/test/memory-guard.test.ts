import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import {
	outcomeOf,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { FakeProbe } from "@joaofnds/flume/testing";

import { RedisBroker } from "../src/redis-broker";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { UnsupportedEvictionPolicyError } from "../src/unsupported-eviction-policy-error";
import { BillingInstances } from "./support/billing-instances";
import { billingSubscription } from "./support/billing-subscription";
import { EmitOutcomes } from "./support/emit-outcomes";
import { GatedParkingHandler } from "./support/gated-parking-handler";
import { InspectedServer } from "./support/inspected-server";
import { memoryNearMaxmemory } from "./support/memory-near-maxmemory";
import { REFUSAL_WITHIN_MS, refusedWithin } from "./support/refused-within";
import { serverConfig } from "./support/server-config";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	describe("memory guard", () => {
		let server: InspectedServer;
		const instances = new BillingInstances();

		beforeAll(async () => {
			server = await InspectedServer.connect();
		});

		afterAll(() => server.disconnect());

		afterEach(() => instances.stop());

		it("refuses an emit with reason memory within a guard read of memory passing 90% of maxmemory", async () => {
			const topic = `orders.${random.id()}`;
			const flume = instances.onTopic(topic);
			await flume.start();
			await flume.emit(topic, 1);

			await using _ = await memoryNearMaxmemory(server.client);
			const elapsedMs = await refusedWithin(
				flume,
				{ topic, reason: "memory" },
				systemClock,
			);

			expect(elapsedMs).toBeLessThan(REFUSAL_WITHIN_MS);
		});

		it("refuses an emit with reason eviction-policy within a guard read of an allkeys policy set at runtime", async () => {
			const topic = `orders.${random.id()}`;
			const flume = instances.onTopic(topic);
			await flume.start();
			await flume.emit(topic, 1);

			await using _ = await serverConfig(server.client, {
				"maxmemory-policy": "allkeys-lru",
			});
			const elapsedMs = await refusedWithin(
				flume,
				{
					topic,
					reason: "eviction-policy",
				},
				systemClock,
			);

			expect(elapsedMs).toBeLessThan(REFUSAL_WITHIN_MS);
		});

		it("refuses the first emit of an instance started while memory is past 90% of maxmemory", async () => {
			const topic = `orders.${random.id()}`;
			await instances.onTopic(topic).declare();
			await using _ = await memoryNearMaxmemory(server.client);
			const restarted = instances.onTopic(topic);
			await restarted.start();

			const refused = await outcomeOf(restarted.emit(topic, 1));

			expect(refused).toBe("memory");
		});

		it("keeps refusing emits with reason memory while the server reloads its dataset, and once it has", async () => {
			const topic = `orders.${random.id()}`;
			const flume = instances.onTopic(topic);
			await flume.start();
			await flume.emit(topic, 1);
			await using nearMaxmemory = new AsyncDisposableStack();
			await using reload = await server.faults.slowReload(async () => {
				nearMaxmemory.use(await memoryNearMaxmemory(server.client));
				await refusedWithin(flume, { topic, reason: "memory" }, systemClock);
			});
			const whileLoading = new EmitOutcomes(flume, topic);

			await whileLoading.emitWhileLoading(server.client);
			await reload.end();

			expect({
				whileLoading: whileLoading.outcomes,
				loaded: await outcomeOf(flume.emit(topic, 1)),
			}).toEqual({ whileLoading: new Set(["memory"]), loaded: "memory" });
		});

		it("parks a failing delivery while it refuses emits for memory", async () => {
			const topic = `orders.${random.id()}`;
			const flumeProbe = new FakeProbe();
			const flume = instances.onTopic(topic, {}, { probe: flumeProbe });
			const handler = new GatedParkingHandler();
			flume.on({ topic, subscription: "charge" }, handler);
			await flume.start();
			await flume.emit(topic, "order-1");
			await handler.held;
			await using _ = await memoryNearMaxmemory(server.client);
			await refusedWithin(flume, { topic, reason: "memory" }, systemClock);

			handler.fail();
			await pollUntil(
				"the order is parked",
				() => flumeProbe.parkedCalls.length > 0,
				10_000,
				systemClock,
			);

			const charge = billingSubscription(new Topic(topic), "charge");

			expect(await server.parking.parkedIds(charge)).not.toEqual([]);
		});

		it("warns at start that memory is unbounded on a server with no maxmemory", async () => {
			await using _ = await serverConfig(server.client, { maxmemory: "0" });
			const topic = `orders.${random.id()}`;
			const probe = new RecordingBrokerProbe();

			await instances.onTopic(topic, { probe }).start();

			expect(probe.memoryUnboundedCalls).toBe(1);
		});

		it("starts silently on a server with a maxmemory", async () => {
			await using _ = await serverConfig(server.client, { maxmemory: "1gb" });
			const topic = `orders.${random.id()}`;
			const probe = new RecordingBrokerProbe();

			await instances.onTopic(topic, { probe }).start();

			expect(probe.memoryUnboundedCalls).toBe(0);
		});

		it("shows the server's memory use and its maxmemory in status() once started", async () => {
			await using _ = await serverConfig(server.client, { maxmemory: "1gb" });
			const flume = instances.onTopic(`orders.${random.id()}`);

			await flume.start();

			expect(flume.status().memory).toEqual({
				usedBytes: expect.any(Number),
				maxBytes: 1024 ** 3,
			});
		});

		it.each(["volatile-lru", "noeviction"])(
			"starts under the %s policy",
			async (policy) => {
				await using _ = await serverConfig(server.client, {
					"maxmemory-policy": policy,
				});
				const topic = `orders.${random.id()}`;
				const flume = instances.onTopic(topic);

				await flume.start();

				expect(flume.status().connected).toBe(true);
			},
		);

		describe("when the server may evict topics", () => {
			it("refuses to start under the allkeys-lru policy", async () => {
				await using _ = await serverConfig(server.client, {
					"maxmemory-policy": "allkeys-lru",
				});
				const topic = `orders.${random.id()}`;

				const refused = await rejectionOf(instances.onTopic(topic).start());

				expect(refused).toEqual(
					expect.objectContaining({
						constructor: UnsupportedEvictionPolicyError,
						policy: "allkeys-lru",
					}),
				);
			});
		});
	});
});
