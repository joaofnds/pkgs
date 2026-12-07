import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
	Flume,
	PublishRefusedError,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import {
	ComposeProject,
	FaultProxy,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { topicStreamKey } from "../src/redis-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";

const RESTART_FILE = join(__dirname, "..", "restart.yaml");
const random = new SystemRandom();
/** Where memory sits against maxmemory: above the guard's 90%, with room for what a reload allocates differently. */
const NEAR_MAXMEMORY = 0.95;
/** Enough data that memory after a reload stays near what it was before. */
const FILLER_KEYS = 50_000;

describe("RedisBroker memory guard across a restart of the server", () => {
	let server: ComposeProject;

	beforeAll(async () => {
		server = await ComposeProject.up({
			file: RESTART_FILE,
			name: `pkgs-test-redis-restart-${random.id()}`,
		});
	}, 120_000);

	afterAll(async () => {
		await server[Symbol.asyncDispose]();
	});

	async function serverUrl(): Promise<string> {
		return `redis://${await server.address("redis", 6379)}`;
	}

	async function connectedInspector() {
		const inspector = createClient({ url: await serverUrl() });
		await inspector.connect();
		return inspector;
	}

	async function storedIn(topic: string): Promise<number> {
		const inspector = await connectedInspector();
		try {
			return await inspector.xLen(topicStreamKey(new Topic(topic)));
		} finally {
			inspector.destroy();
		}
	}

	/** Fills memory to 95% of a maxmemory the server keeps in its configuration file and dataset across a restart. */
	async function memoryNearMaxmemoryAcrossRestarts(): Promise<void> {
		const inspector = await connectedInspector();
		try {
			await inspector.sendCommand([
				"DEBUG",
				"POPULATE",
				String(FILLER_KEYS),
				"flume-test-filler",
				"100",
			]);
			const info = await inspector.info("memory");
			const used = Number(/^used_memory:(\d+)\r?$/m.exec(info)?.[1]);
			await inspector.configSet({
				maxmemory: String(Math.ceil(used / NEAR_MAXMEMORY)),
				"maxmemory-policy": "noeviction",
			});
			await inspector.configRewrite();
			await inspector.sendCommand(["SAVE"]);
		} finally {
			inspector.destroy();
		}
	}

	function refusal(emit: Promise<void>): Promise<unknown> {
		return emit.then(
			() => "stored",
			(error: unknown) =>
				error instanceof PublishRefusedError ? error.reason : error,
		);
	}

	it("refuses every emit with reason memory while the server restarts and once the broker has reconnected to it", async () => {
		const topic = `orders.${random.id()}`;
		using proxy = await FaultProxy.start(await serverUrl());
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
		);
		const storedBefore = await storedIn(topic);
		const outcomes = new Set<unknown>();
		async function emitted(): Promise<void> {
			outcomes.add(await refusal(flume.emit(topic, 1)));
		}

		await server.stop("redis");
		await pollUntil(
			"the broker reports its connection lost",
			async () => {
				await emitted();
				return probe.connectionEvents.includes("disconnected");
			},
			5_000,
		);
		await server.start("redis");
		proxy.retarget(await serverUrl());
		await pollUntil(
			"the broker reconnects",
			async () => {
				await emitted();
				return probe.connectionEvents.includes("reconnected");
			},
			15_000,
		);
		await emitted();
		await flume.stop();

		expect({
			outcomes,
			storedSince: (await storedIn(topic)) - storedBefore,
		}).toEqual({ outcomes: new Set(["memory"]), storedSince: 0 });
	}, 60_000);
});
