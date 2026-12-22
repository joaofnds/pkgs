import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Flume, SystemClock, SystemRandom, Topic } from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import { redisBroker } from "../src/index";
import { topicStreamKey } from "../src/redis-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { refusal } from "./support/emit-refusal";
import { RestartableRedis } from "./support/restartable-redis";
import { usedMemory } from "./support/used-memory";

const systemClock = new SystemClock();
const random = new SystemRandom();
/** Where memory sits against maxmemory: above the guard's 90%, with room for what a reload allocates differently. */
const NEAR_MAXMEMORY = 0.95;
/** Enough data that memory after a reload stays near what it was before. */
const FILLER_KEYS = 50_000;

describe("RedisBroker memory guard across a restart of the server", () => {
	let server: RestartableRedis;

	beforeAll(async () => {
		server = await RestartableRedis.up(random);
	}, 120_000);

	afterAll(async () => {
		await server[Symbol.asyncDispose]();
	});

	async function storedIn(topic: string): Promise<number> {
		return server.withClient((client) =>
			client.xLen(topicStreamKey(new Topic(topic))),
		);
	}

	/** Fills memory to 95% of a maxmemory the server keeps in its configuration file and dataset across a restart. */
	async function memoryNearMaxmemoryAcrossRestarts(): Promise<void> {
		await server.withClient(async (client) => {
			await client.sendCommand([
				"DEBUG",
				"POPULATE",
				String(FILLER_KEYS),
				"flume-test-filler",
				"100",
			]);
			await client.configSet({
				maxmemory: String(
					Math.ceil((await usedMemory(client)) / NEAR_MAXMEMORY),
				),
				"maxmemory-policy": "noeviction",
			});
			await client.configRewrite();
			await client.sendCommand(["SAVE"]);
		});
	}

	it("refuses every emit with reason memory while the server restarts and once the broker has reconnected to it", async () => {
		const topic = `orders.${random.id()}`;
		using proxy = await FaultProxy.start(await server.url());
		const probe = new RecordingBrokerProbe();
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: proxy.url, probe }),
			probe: new FakeProbe(),
		});
		flume.topic(topic);
		await flume.start();
		await memoryNearMaxmemoryAcrossRestarts();
		await pollUntil(
			"an emit refuses with reason memory",
			async () => (await refusal(flume.emit(topic, 1))) === "memory",
			5_000,
			systemClock,
		);
		const storedBefore = await storedIn(topic);
		const outcomes = new Set<unknown>();
		async function emitted(): Promise<void> {
			outcomes.add(await refusal(flume.emit(topic, 1)));
		}

		await server.stop();
		await pollUntil(
			"the broker reports its connection lost",
			async () => {
				await emitted();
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
				await emitted();
				return probe.connectionEvents.includes("reconnected");
			},
			15_000,
			systemClock,
		);
		await emitted();
		await flume.stop();

		expect({
			outcomes,
			storedSince: (await storedIn(topic)) - storedBefore,
		}).toEqual({ outcomes: new Set(["memory"]), storedSince: 0 });
	}, 60_000);
});
