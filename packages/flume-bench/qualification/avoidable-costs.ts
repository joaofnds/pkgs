import assert from "node:assert/strict";
import {
	DeliveryMode,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	LoggingProbe,
	MAX_PAYLOAD_BYTES,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import {
	AckPolicy,
	type JetStreamClient,
	jetstream,
	jetstreamManager,
	StorageType,
} from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { createClient } from "redis";
import { natsAdmin, redisAdminUrl } from "../benchmark/bench-endpoints";
import { latencySummary } from "../benchmark/bench-report";
import { reportFailure } from "./failure-report";
import { eventually } from "./local-broker-lab";
import {
	environment,
	natsStorage,
	qualifiedNatsStore,
	qualifiedRedisStore,
	redisStorage,
} from "./workload-environment";

const sizes = [1024, 4096, 61440];
const silent = { info() {}, warn() {}, error() {} };
let sink = 0;

function spread(samples: ReturnType<typeof latencySummary>[]) {
	const range = (quantile: "p50" | "p95" | "p99") => {
		const values = samples.map((sample) => sample[quantile]);
		return { min: Math.min(...values), max: Math.max(...values) };
	};

	return { samples, p50: range("p50"), p95: range("p95"), p99: range("p99") };
}

async function awaitedMicros(
	warmup: number,
	count: number,
	operation: () => Promise<unknown>,
) {
	for (let i = 0; i < warmup; i++) await operation();
	const samples = [];
	for (let sample = 0; sample < 3; sample++) {
		const durations: number[] = [];
		for (let i = 0; i < count; i++) {
			const start = performance.now();
			await operation();
			durations.push((performance.now() - start) * 1000);
		}
		samples.push(latencySummary(durations));
	}
	return spread(samples);
}

function batchedNanos(operation: () => number) {
	const batch = 100;
	for (let i = 0; i < 100_000; i++) sink ^= operation();
	const samples = [];
	for (let sample = 0; sample < 3; sample++) {
		const durations: number[] = [];
		for (let b = 0; b < 2000; b++) {
			const start = performance.now();
			for (let i = 0; i < batch; i++) sink ^= operation();
			durations.push(((performance.now() - start) * 1e6) / batch);
		}
		samples.push(latencySummary(durations));
	}
	return spread(samples);
}

function copyCosts() {
	const id = new EventId({ producer: "costs", value: "1" });
	return Object.fromEntries(
		sizes.map((size) => {
			const body = Buffer.alloc(size, 120);
			const frame = (capacity: number) =>
				Envelope.encode({ id, dispatchedAt: new Date() }, capacity, (to) => {
					to.set(body);
					return size;
				}).byteLength;
			return [
				size,
				{
					redisPublishCopy: batchedNanos(() => {
						const payload = Buffer.allocUnsafeSlow(body.byteLength);
						payload.set(body);
						return payload[size - 1];
					}),
					emitFrameAtMaxPayload: batchedNanos(() => frame(MAX_PAYLOAD_BYTES)),
					emitFrameAtPayload: batchedNanos(() => frame(size)),
				},
			];
		}),
	);
}

async function corePath(size: number) {
	const broker = new FakeBroker();
	const flume = new Flume({
		namespace: "costs",
		broker,
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe: new LoggingProbe(silent),
	});
	const handler = { async handle() {} };
	flume.on("costs", "worker", handler);
	await flume.start();

	const subscription = new Subscription({
		topic: new Topic("costs"),
		namespace: "costs",
		name: "worker",
		handler,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		delivery: DeliveryMode.Competing,
	});
	const payload = "x".repeat(size - 2);
	let id = 0;

	try {
		return await awaitedMicros(2000, 5000, async () => {
			await flume.emit("costs", payload);
			const [message] = broker.published.splice(0);
			await broker.deliverFresh(subscription, {
				id: String(id++),
				body: message.body,
			});
		});
	} finally {
		await flume.stop();
	}
}

function redisClient() {
	return createClient({
		url: redisAdminUrl,
		RESP: 2,
		socket: { connectTimeout: 2000, reconnectStrategy: false },
	}).on("error", () => {});
}

async function redisCosts() {
	const client = redisClient();
	await client.connect();

	try {
		const info = await client.info("server");
		const xadd: Record<number, ReturnType<typeof spread>> = {};

		for (const size of sizes) {
			const body = Buffer.alloc(size, 120);
			xadd[size] = await awaitedMicros(200, 1000, async () => {
				await client.xAdd("costs:rtt", "*", { payload: body });
			});
			await client.del("costs:rtt");
		}

		return {
			version: info.match(/redis_version:(\S+)/)?.[1],
			xadd,
			...(await pendingPage(client)),
		};
	} finally {
		await client.close();
	}
}

async function pendingPage(client: ReturnType<typeof redisClient>) {
	const stream = "costs:pending";
	await client.xGroupCreate(stream, "g", "0", { MKSTREAM: true });

	const ids: string[] = [];
	for (let i = 0; i < 4; i++)
		ids.push(await client.xAdd(stream, "*", { payload: "x" }));
	await client.xReadGroup("g", "dead", { key: stream, id: ">" }, { COUNT: 4 });

	const pending = await client.xPendingRange(stream, "g", "-", "+", 5);
	assert.equal(pending.length, 4, "a page of four pending entries");

	return {
		pendingPageById: await awaitedMicros(500, 2000, () =>
			Promise.all(
				ids.map((id) => client.xPendingRange(stream, "g", id, id, 1)),
			),
		),
		pendingPageByRange: await awaitedMicros(500, 2000, () =>
			client.xPendingRange(stream, "g", ids[0], ids[3], 4),
		),
	};
}

async function natsCosts() {
	const nc = await connect({ ...natsAdmin, timeout: 2000 });

	try {
		const manager = await eventually(() =>
			jetstreamManager(nc, { timeout: 2000 }),
		);
		const js = jetstream(nc);

		for (const [name, subject] of [
			["COSTS", "costs.rtt"],
			["COSTS_PULL", "costs.pull"],
		])
			await eventually(() =>
				manager.streams.add({
					name,
					subjects: [subject],
					num_replicas: 3,
					storage: StorageType.File,
				}),
			);

		const publish: Record<number, ReturnType<typeof spread>> = {};
		for (const size of sizes) {
			const body = Buffer.alloc(size, 120);
			publish[size] = await awaitedMicros(200, 1000, () =>
				js.publish("costs.rtt", body),
			);
			await manager.streams.purge("COSTS");
		}

		return {
			version: nc.info?.version,
			publish,
			fetchOneWaiting: await fetchOne(js, manager),
		};
	} finally {
		await nc.close();
	}
}

async function fetchOne(
	js: JetStreamClient,
	manager: Awaited<ReturnType<typeof jetstreamManager>>,
) {
	const body = Buffer.alloc(1024, 120);
	for (let i = 0; i < 3500; i++) await js.publish("costs.pull", body);

	await eventually(() =>
		manager.consumers.add("COSTS_PULL", {
			durable_name: "puller",
			ack_policy: AckPolicy.Explicit,
			num_replicas: 3,
		}),
	);
	const consumer = await js.consumers.get("COSTS_PULL", "puller");

	return awaitedMicros(500, 1000, async () => {
		const messages = await consumer.fetch({ max_messages: 1, expires: 2000 });

		let received = 0;
		for await (const message of messages) {
			message.ack();
			received++;
		}

		assert.equal(received, 1, "a waiting message per pull");
	});
}

async function main() {
	assert.equal(
		process.env.FLUME_WORKLOAD_PROFILE,
		"replicated",
		"costs are judged against the qualified profile",
	);
	const redisStores = await redisStorage();
	const natsStores = await natsStorage();
	for (const store of Object.values(redisStores))
		assert.deepEqual(store, qualifiedRedisStore, "Redis at a fixed 1 ms fsync");
	for (const store of Object.values(natsStores))
		assert.deepEqual(
			store,
			qualifiedNatsStore,
			"each JetStream store on tmpfs",
		);
	const storage = { ...redisStores, ...natsStores };

	const copies = copyCosts();
	const core: Record<number, ReturnType<typeof spread>> = {};
	for (const size of sizes) core[size] = await corePath(size);
	const redis = await redisCosts();
	const nats = await natsCosts();
	assert.ok(Number.isInteger(sink));

	console.log(
		JSON.stringify({
			type: "avoidable-costs",
			units: { timed: "us per operation", cpu: "ns per operation" },
			identity: {
				...environment([]),
				profile: "replicated",
				storage,
			},
			cpu: copies,
			timed: { core, redis, nats },
		}),
	);
}

void main().catch(reportFailure);
