import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { FaultProxy, outcomeOf, pollUntil } from "@joaofnds/flume-test-support";

import { RedisBroker } from "../src/redis-broker";
import { topicStreamKey } from "../src/redis-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BillingInstances } from "./support/billing-instances";
import { EmitOutcomes } from "./support/emit-outcomes";
import { keepMemoryNearMaxmemory } from "./support/keep-memory-near-maxmemory";
import { RestartableRedis } from "./support/restartable-redis";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	describe("memory guard across a restart of the server", () => {
		let server: RestartableRedis;

		beforeAll(async () => {
			server = await RestartableRedis.up(random);
		}, 120_000);

		afterAll(async () => {
			await server[Symbol.asyncDispose]();
		}, 120_000);

		it("refuses every emit with reason memory while the server restarts and once the broker has reconnected to it", async () => {
			const topic = `orders.${random.id()}`;
			const stream = topicStreamKey(new Topic(topic));
			using proxy = await FaultProxy.start(await server.url());
			await using instances = new BillingInstances();
			const probe = new RecordingBrokerProbe();
			const flume = instances.onTopic(topic, { url: proxy.url, probe });
			await flume.start();
			await keepMemoryNearMaxmemory(server);
			await pollUntil(
				"an emit refuses with reason memory",
				async () => {
					const outcome = await outcomeOf(flume.emit(topic, 1));
					return outcome === "memory";
				},
				5_000,
				systemClock,
			);
			const storedBefore = await server.streamLength(stream);
			const emits = new EmitOutcomes(flume, topic);

			await server.stop();
			await pollUntil(
				"the broker reports its connection lost",
				async () => {
					await emits.emit();
					return probe.connectionEvents.includes("disconnected");
				},
				5_000,
				systemClock,
			);
			await server.start();
			proxy.retarget(await server.url());
			await pollUntil(
				"the broker reconnects",
				async () => {
					await emits.emit();
					return probe.connectionEvents.includes("reconnected");
				},
				15_000,
				systemClock,
			);
			await emits.emit();
			await flume.stop();

			const storedAfter = await server.streamLength(stream);
			expect({
				outcomes: emits.outcomes,
				storedSince: storedAfter - storedBefore,
			}).toEqual({ outcomes: new Set(["memory"]), storedSince: 0 });
		}, 60_000);
	});
});
