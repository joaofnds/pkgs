import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	GapCount,
	GapTotals,
	SubscriptionAddress,
	SweptGap,
	SystemRandom,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import {
	AckPolicy,
	DeliverPolicy,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	PurgeOpts,
} from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { topicStreamName, topicSubject } from "../src/nats-names";
import { NatsRetentionSweep } from "../src/nats-retention-sweep";
import {
	JetStreamSession,
	NatsTopologyStore,
} from "../src/nats-topology-store";
import { brokerUrl } from "./broker-url";

const random = new SystemRandom();
const STORED = 5;
const KEPT_FROM = 4;
const PERIOD_MS = 60_000;
const SHORT_PERIOD_MS = 1_000;
const PUBLISH_BATCH = 1_000;
const NOTHING: GapTotals = {
	neverDelivered: { count: 0, bound: "exact" },
	removedWhilePending: { count: 0, bound: "exact" },
	unknown: 0,
};

function atMost(count: number): GapCount {
	return { count, bound: "atMost" };
}

/** Writes a sweep's intent, and refuses every later write as a sweep that lost its connection would. */
function countWriteRefused(client: JetStreamClient): JetStreamClient {
	let writes = 0;
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return (...args: Parameters<JetStreamClient["publish"]>) => {
					writes += 1;
					return writes === 1
						? target.publish(...args)
						: Promise.reject(new Error("the sweep lost its connection"));
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function purgeRefused(manager: JetStreamManager): JetStreamManager {
	return purgedBy(manager, () =>
		Promise.reject(new Error("the sweep stopped")),
	);
}

/** Records the options of each purge, then purges. */
function purgesRecorded(
	manager: JetStreamManager,
	purges: (PurgeOpts | undefined)[],
): JetStreamManager {
	return purgedBy(manager, (stream, options) => {
		purges.push(options);
		return manager.streams.purge(stream, options);
	});
}

function purgedBy(
	manager: JetStreamManager,
	purge: JetStreamManager["streams"]["purge"],
): JetStreamManager {
	const streams = new Proxy(manager.streams, {
		get(target, property) {
			if (property === "purge") return purge;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	return new Proxy(manager, {
		get(target, property) {
			if (property === "streams") return streams;
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

interface SweepOptions {
	readonly periodMs?: number;
	readonly signal?: AbortSignal;
	readonly by?: NatsRetentionSweep;
	readonly counted?: (gap: SweptGap) => void;
}

describe(NatsRetentionSweep, () => {
	let connection: NatsConnection;
	let manager: JetStreamManager;
	let client: JetStreamClient;
	let retention: NatsRetentionSweep;

	beforeAll(async () => {
		connection = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(connection);
		client = jetstream(connection);
		const session: JetStreamSession = {
			manager,
			client,
			state: { connected: true },
		};
		await new NatsTopologyStore(() => session, 1).serverTime();
		retention = new NatsRetentionSweep(() => session);
	});

	afterAll(() => connection.close());

	function uniqueTopic(): Topic {
		return new Topic(`orders.${random.id()}`);
	}

	/** Stores each message in a millisecond of its own and returns when the kept ones begin. */
	async function stored(topic: Topic, count = STORED): Promise<number> {
		await manager.streams.add({
			name: topicStreamName(topic),
			subjects: [topicSubject(topic)],
		});
		for (let message = 1; message <= count; message += 1) {
			await client.publish(topicSubject(topic), `${message}`);
			await Bun.sleep(2);
		}
		return storedAtMs(topic, KEPT_FROM);
	}

	/** Stores `count` messages at once and returns a cutoff past the last of them. */
	async function backlog(topic: Topic, count: number): Promise<number> {
		await manager.streams.add({
			name: topicStreamName(topic),
			subjects: [topicSubject(topic)],
		});
		for (let from = 1; from <= count; from += PUBLISH_BATCH) {
			const batch = Math.min(PUBLISH_BATCH, count - from + 1);
			await Promise.all(
				Array.from({ length: batch }, (_, index) =>
					client.publish(topicSubject(topic), `${from + index}`),
				),
			);
		}
		return (await storedAtMs(topic, count)) + 1;
	}

	function recordingPurges(purges: (PurgeOpts | undefined)[]) {
		return new NatsRetentionSweep(() => ({
			manager: purgesRecorded(manager, purges),
			client,
			state: { connected: true },
		}));
	}

	async function storedAtMs(topic: Topic, seq: number): Promise<number> {
		const message = await manager.streams.getMessage(topicStreamName(topic), {
			seq,
		});
		if (message === null) throw new Error(`no message at ${seq}`);
		return message.time.getTime();
	}

	async function consumer(
		topic: Topic,
		name: string,
		progress: { read: number; acknowledged: readonly number[] },
	): Promise<void> {
		const durable = `billing__${name}`;
		await manager.consumers.add(topicStreamName(topic), {
			durable_name: durable,
			ack_policy: AckPolicy.Explicit,
			deliver_policy: DeliverPolicy.All,
		});
		if (progress.read === 0) return;

		const messages = await (
			await client.consumers.get(topicStreamName(topic), durable)
		).fetch({ max_messages: progress.read, expires: 2_000 });
		let read = 0;
		for await (const message of messages) {
			read += 1;
			if (progress.acknowledged.includes(read)) await message.ackAck();
			if (read === progress.read) break;
		}
	}

	function sweepOf(
		topic: Topic,
		cutoffMs: number,
		{
			periodMs = PERIOD_MS,
			signal = new AbortController().signal,
			by = retention,
			counted = () => {},
		}: SweepOptions = {},
	) {
		const sweep: TopicSweep = {
			topic,
			strategy: "window",
			cutoffMs,
			periodMs,
			signal,
			counted,
			parkings: [],
			expired: () => {},
		};
		return by.sweep(sweep);
	}

	async function reported(
		topic: Topic,
		cutoffMs: number,
		options: SweepOptions = {},
	): Promise<SweptGap[]> {
		const counted: SweptGap[] = [];
		await sweepOf(topic, cutoffMs, {
			...options,
			counted: (gap) => counted.push(gap),
		});
		return counted;
	}

	function charge(topic: Topic): SubscriptionAddress {
		return new SubscriptionAddress({
			topic,
			namespace: "billing",
			name: "charge",
		});
	}

	async function remaining(topic: Topic): Promise<number[]> {
		const { state } = await manager.streams.info(topicStreamName(topic));
		return state.messages === 0
			? []
			: Array.from(
					{ length: state.last_seq - state.first_seq + 1 },
					(_, index) => state.first_seq + index,
				);
	}

	async function totalsOf(
		topic: Topic,
		name: string,
	): Promise<GapTotals | undefined> {
		const gaps = await retention.gaps(topic);
		return gaps.find(({ subscription }) => subscription.name === name)?.totals;
	}

	it("removes what the topic stored before the cutoff", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);

		await sweepOf(topic, cutoffMs);

		expect(await remaining(topic)).toEqual([4, 5]);
	});

	it("purges a backlog in steps of at most 10,000 messages until the cutoff", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await backlog(topic, 25_000);
		const purges: (PurgeOpts | undefined)[] = [];

		await sweepOf(topic, cutoffMs, { by: recordingPurges(purges) });

		expect({ remaining: await remaining(topic), purges }).toEqual({
			remaining: [],
			purges: [{ seq: 10_001 }, { seq: 20_001 }, { seq: 25_001 }],
		});
	});

	it("counts what a subscription had yet to receive as never delivered", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 0, acknowledged: [] });

		await sweepOf(topic, cutoffMs);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			neverDelivered: atMost(3),
		});
	});

	it("counts what a subscription held as removed while pending", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 5, acknowledged: [1] });

		await sweepOf(topic, cutoffMs);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			removedWhilePending: atMost(2),
		});
	});

	it("counts only what a subscription held when it acknowledged out of order", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 3, acknowledged: [2] });

		await sweepOf(topic, cutoffMs);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			removedWhilePending: atMost(2),
		});
	});

	it("counts nothing for a consumer flume did not create", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await manager.consumers.add(topicStreamName(topic), {
			durable_name: "inspector",
			ack_policy: AckPolicy.Explicit,
		});

		await sweepOf(topic, cutoffMs);

		expect(await retention.gaps(topic)).toEqual([]);
	});

	it("counts nothing for a subscription that acknowledged what was removed", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 5, acknowledged: [1, 2, 3, 4, 5] });

		await sweepOf(topic, cutoffMs);

		expect(await totalsOf(topic, "charge")).toBeUndefined();
	});

	it("counts each subscription by its own position", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 2, acknowledged: [1, 2] });
		await consumer(topic, "audit", { read: 0, acknowledged: [] });

		await sweepOf(topic, cutoffMs);

		expect({
			charge: await totalsOf(topic, "charge"),
			audit: await totalsOf(topic, "audit"),
		}).toEqual({
			charge: { ...NOTHING, neverDelivered: atMost(1) },
			audit: { ...NOTHING, neverDelivered: atMost(3) },
		});
	});

	it("adds each sweep's counts to the totals", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 4, acknowledged: [1] });
		await consumer(topic, "audit", { read: 0, acknowledged: [] });
		await sweepOf(topic, cutoffMs);

		await sweepOf(topic, await storedAtMs(topic, STORED));

		expect({
			charge: await totalsOf(topic, "charge"),
			audit: await totalsOf(topic, "audit"),
		}).toEqual({
			charge: { ...NOTHING, removedWhilePending: atMost(3) },
			audit: { ...NOTHING, neverDelivered: atMost(4) },
		});
	});

	it("reports each count it adds to a subscription's totals once their write lands", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 1, acknowledged: [] });

		const counted = await reported(topic, cutoffMs);

		expect(counted).toEqual([
			{ subscription: charge(topic), cause: "never-delivered", ...atMost(2) },
			{
				subscription: charge(topic),
				cause: "removed-while-pending",
				...atMost(1),
			},
		]);
	});

	it("reports nothing when the write of its counts fails", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 0, acknowledged: [] });
		const session: JetStreamSession = {
			manager,
			client: countWriteRefused(client),
			state: { connected: true },
		};
		const disconnected = new NatsRetentionSweep(() => session);
		const counted: SweptGap[] = [];

		await sweepOf(topic, cutoffMs, {
			by: disconnected,
			counted: (gap) => counted.push(gap),
		}).catch(() => {});

		expect(counted).toEqual([]);
	});

	it("sweeps a topic with no stream without failing", async () => {
		const topic = uniqueTopic();

		await sweepOf(topic, Date.now());

		expect(await retention.gaps(topic)).toEqual([]);
	});

	describe("when an earlier sweep died between recording its intent and its purge", () => {
		const died = () =>
			new NatsRetentionSweep(() => ({
				manager: purgeRefused(manager),
				client,
				state: { connected: true },
			}));

		it("completes that sweep's purge and count before its own once twice the period has passed", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			await sweepOf(topic, cutoffMs, { by: died() }).catch(() => {});
			await Bun.sleep(2 * SHORT_PERIOD_MS + 100);

			await sweepOf(topic, await storedAtMs(topic, STORED), {
				periodMs: SHORT_PERIOD_MS,
			});

			expect({
				remaining: await remaining(topic),
				gaps: await retention.gaps(topic),
			}).toEqual({
				remaining: [5],
				gaps: [
					{
						subscription: expect.objectContaining({ name: "charge" }),
						totals: { ...NOTHING, neverDelivered: atMost(4) },
						parked: { expired: 0, unknown: 0 },
					},
				],
			});
		});

		it("reports the counts of that sweep once it completes them, then its own", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			await sweepOf(topic, cutoffMs, { by: died() }).catch(() => {});
			await Bun.sleep(2 * SHORT_PERIOD_MS + 100);

			const counted = await reported(topic, await storedAtMs(topic, STORED), {
				periodMs: SHORT_PERIOD_MS,
			});

			expect(counted).toEqual([
				{ subscription: charge(topic), cause: "never-delivered", ...atMost(3) },
				{ subscription: charge(topic), cause: "never-delivered", ...atMost(1) },
			]);
		});

		it("completes that sweep's purge in steps of at most 10,000 messages", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await backlog(topic, 25_000);
			await sweepOf(topic, cutoffMs, { by: died() }).catch(() => {});
			await Bun.sleep(2 * SHORT_PERIOD_MS + 100);
			const purges: (PurgeOpts | undefined)[] = [];

			await sweepOf(topic, cutoffMs, {
				periodMs: SHORT_PERIOD_MS,
				by: recordingPurges(purges),
			});

			expect({ remaining: await remaining(topic), purges }).toEqual({
				remaining: [],
				purges: [{ seq: 10_001 }, { seq: 20_001 }, { seq: 25_001 }],
			});
		});

		it("removes nothing while that sweep may still run", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await sweepOf(topic, cutoffMs, { by: died() }).catch(() => {});
			await Bun.sleep(1.5 * SHORT_PERIOD_MS);

			await sweepOf(topic, cutoffMs, { periodMs: SHORT_PERIOD_MS });

			expect(await remaining(topic)).toEqual([1, 2, 3, 4, 5]);
		});
	});

	describe("when its period has passed before it starts", () => {
		it("removes nothing", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			const ended = new AbortController();
			ended.abort();

			await sweepOf(topic, cutoffMs, { signal: ended.signal });

			expect(await remaining(topic)).toEqual([1, 2, 3, 4, 5]);
		});
	});
});
