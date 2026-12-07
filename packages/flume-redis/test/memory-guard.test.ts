import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	Flume,
	PermanentFailure,
	PublishRefusedError,
	SystemRandom,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { MEMORY_READ_INTERVAL_MS } from "../src/redis-memory-guard";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { UnsupportedEvictionPolicyError } from "../src/unsupported-eviction-policy-error";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { ServerFaults } from "./server-faults";

const random = new SystemRandom();
/** Where memory sits against maxmemory in these tests: above the guard's 90%, and far enough below maxmemory that the server still takes writes. */
const NEAR_MAXMEMORY = 0.95;
/** A read once a second, plus what one read and one emit take. */
const REFUSAL_WITHIN_MS = MEMORY_READ_INTERVAL_MS + 500;

describe("RedisBroker memory guard", () => {
	let inspector: ReturnType<typeof createClient>;
	let flumes: Flume[] = [];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	function instance(
		topic: string,
		probe: RecordingBrokerProbe = new RecordingBrokerProbe(),
		flumeProbe: FakeProbe = new FakeProbe(),
	): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl(), probe }),
			probe: flumeProbe,
		});
		flumes.push(flume);
		flume.topic(topic);
		return flume;
	}

	async function serverConfig(
		settings: Record<string, string>,
	): Promise<AsyncDisposable> {
		const previous = await inspector.configGet(Object.keys(settings));
		await inspector.configSet(settings);
		return {
			[Symbol.asyncDispose]: async () => {
				await inspector.configSet(previous);
			},
		};
	}

	async function memoryNearMaxmemory(): Promise<AsyncDisposable> {
		const info = await inspector.info("memory");
		const used = Number(/^used_memory:(\d+)\r?$/m.exec(info)?.[1]);
		return serverConfig({
			maxmemory: String(Math.ceil(used / NEAR_MAXMEMORY)),
			"maxmemory-policy": "noeviction",
		});
	}

	async function serverLoading(): Promise<boolean> {
		return /^loading:1\r?$/m.test(await inspector.info("persistence"));
	}

	function refusal(emit: Promise<void>): Promise<unknown> {
		return emit.then(
			() => "stored",
			(error: unknown) =>
				error instanceof PublishRefusedError ? error.reason : error,
		);
	}

	async function refusedWithin(
		flume: Flume,
		{ topic, reason }: { readonly topic: string; readonly reason: string },
	): Promise<number> {
		const startedAt = performance.now();
		await pollUntil(
			`an emit refuses with reason ${reason}`,
			async () => (await refusal(flume.emit(topic, 1))) === reason,
			5_000,
		);
		return performance.now() - startedAt;
	}

	it("refuses an emit with reason memory within a second of memory passing 90% of maxmemory", async () => {
		const topic = `orders.${random.id()}`;
		const flume = instance(topic);
		await flume.start();
		await flume.emit(topic, 1);

		await using _ = await memoryNearMaxmemory();
		const elapsedMs = await refusedWithin(flume, { topic, reason: "memory" });

		expect(elapsedMs).toBeLessThan(REFUSAL_WITHIN_MS);
	});

	it("refuses an emit with reason eviction-policy within a second of an allkeys policy set at runtime", async () => {
		const topic = `orders.${random.id()}`;
		const flume = instance(topic);
		await flume.start();
		await flume.emit(topic, 1);

		await using _ = await serverConfig({ "maxmemory-policy": "allkeys-lru" });
		const elapsedMs = await refusedWithin(flume, {
			topic,
			reason: "eviction-policy",
		});

		expect(elapsedMs).toBeLessThan(REFUSAL_WITHIN_MS);
	});

	it("refuses the first emit of an instance started while memory is past 90% of maxmemory", async () => {
		const topic = `orders.${random.id()}`;
		await instance(topic).declare();
		await using _ = await memoryNearMaxmemory();
		const restarted = instance(topic);
		await restarted.start();

		expect(await refusal(restarted.emit(topic, 1))).toBe("memory");
	});

	it("keeps refusing emits with reason memory while the server reloads its dataset, and once it has", async () => {
		const topic = `orders.${random.id()}`;
		const flume = instance(topic);
		await flume.start();
		await flume.emit(topic, 1);
		await using nearMaxmemory = new AsyncDisposableStack();
		await using reload = await new ServerFaults(inspector).slowReload(
			async () => {
				nearMaxmemory.use(await memoryNearMaxmemory());
				await refusedWithin(flume, { topic, reason: "memory" });
			},
		);

		const whileLoading = new Set<unknown>();
		while (await serverLoading())
			whileLoading.add(await refusal(flume.emit(topic, 1)));
		await reload.end();

		expect({
			whileLoading,
			loaded: await refusal(flume.emit(topic, 1)),
		}).toEqual({ whileLoading: new Set(["memory"]), loaded: "memory" });
	});

	it("parks a failing delivery while it refuses emits for memory", async () => {
		const topic = `orders.${random.id()}`;
		const flumeProbe = new FakeProbe();
		const flume = instance(topic, new RecordingBrokerProbe(), flumeProbe);
		const charging = Promise.withResolvers<void>();
		const fails = Promise.withResolvers<void>();
		flume.on(topic, "charge", {
			handle: async () => {
				charging.resolve();
				await fails.promise;
				throw new PermanentFailure("the order cannot be charged");
			},
		});
		await flume.start();
		await flume.emit(topic, "order-1");
		await charging.promise;
		await using _ = await memoryNearMaxmemory();
		await refusedWithin(flume, { topic, reason: "memory" });

		fails.resolve();

		await pollUntil(
			"the order is parked",
			() => flumeProbe.parkedCalls.length > 0,
			10_000,
		);
	});

	it("warns at start that memory is unbounded on a server with no maxmemory", async () => {
		await using _ = await serverConfig({ maxmemory: "0" });
		const topic = `orders.${random.id()}`;
		const probe = new RecordingBrokerProbe();

		await instance(topic, probe).start();

		expect(probe.memoryUnboundedCalls).toBe(1);
	});

	it("starts silently on a server with a maxmemory", async () => {
		await using _ = await serverConfig({ maxmemory: "1gb" });
		const topic = `orders.${random.id()}`;
		const probe = new RecordingBrokerProbe();

		await instance(topic, probe).start();

		expect(probe.memoryUnboundedCalls).toBe(0);
	});

	it("shows the server's memory use and its maxmemory in status() once started", async () => {
		await using _ = await serverConfig({ maxmemory: "1gb" });
		const flume = instance(`orders.${random.id()}`);

		await flume.start();

		expect(flume.status().memory).toEqual({
			usedBytes: expect.any(Number),
			maxBytes: 1024 ** 3,
		});
	});

	it("refuses to start under the allkeys-lru policy", async () => {
		await using _ = await serverConfig({ "maxmemory-policy": "allkeys-lru" });
		const topic = `orders.${random.id()}`;

		const refused = await rejectionOf(instance(topic).start());

		expect(refused).toEqual(
			expect.objectContaining({
				constructor: UnsupportedEvictionPolicyError,
				policy: "allkeys-lru",
			}),
		);
	});

	it.each(["volatile-lru", "noeviction"])(
		"starts under the %s policy",
		async (policy) => {
			await using _ = await serverConfig({ "maxmemory-policy": policy });
			const topic = `orders.${random.id()}`;
			const flume = instance(topic);

			await flume.start();

			expect(flume.status().connected).toBe(true);
		},
	);
});
