import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
} from "bun:test";
import {
	DeliveryMode,
	GapCount,
	GapTotals,
	ParkedExpiry,
	ParkedExpiryTotals,
	ParkingSweep,
	RetentionStrategy,
	RetryPolicy,
	SHORTEST_SWEEP_SHARE,
	Subscription,
	SubscriptionAddress,
	SweepRefusedError,
	SweptGap,
	SystemClock,
	SystemRandom,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import {
	ClientClosedError,
	MultiErrorReply,
	SimpleError,
	WatchError,
} from "redis";
import { RedisConnection } from "../src/redis-connection";
import {
	gapsKey,
	groupName,
	parkingStreamKey,
	redriveStreamKey,
	retainedStartsKey,
	subscriptionIndexKey,
	sweepIntentKey,
	sweepLockKey,
	topicStreamKey,
} from "../src/redis-keys";
import { instancePositionGroup } from "../src/redis-position";
import { RedisRetentionSweep } from "../src/redis-retention-sweep";
import { RedisTopologyStore } from "../src/redis-topology-store";
import { RedisTransactions } from "../src/redis-transactions";
import { rejectionOf } from "../src/test-support/rejection-of";
import { brokerUrl } from "./broker-url";
import { intercepting } from "./intercepting";
import { OpenedConnections } from "./support/opened-connections";

const systemClock = new SystemClock();
const random = new SystemRandom();
const STORED_AT_MS = [1_000, 2_000, 3_000, 4_000, 5_000];
const CUTOFF_MS = 4_000;
const PERIOD_MS = 60_000;
const INSTANCE_ID = "sweep-test-instance";
const ANOTHER_INSTANCE_ID = "00000000000000bb";
const SHORT_PERIOD_MS = 5;
/** The first chunk of a sweep over the five stored or parked messages trims nothing, since their one node holds messages inside the age. */
const SECOND_CHUNK = 2;
/** A node and a half under the server's default of 100 messages a node, so an approximate trim at 121 leaves the second node whole. */
const NODE_AND_A_HALF_MS = Array.from({ length: 150 }, (_, index) => index + 1);
const NOTHING: GapTotals = {
	neverDelivered: exact(0),
	removedWhilePending: exact(0),
	unknown: 0,
};

interface SweepOptions {
	readonly strategy?: RetentionStrategy;
	readonly cutoffMs?: number;
	readonly periodMs?: number;
	readonly signal?: AbortSignal;
	readonly by?: RedisRetentionSweep;
	readonly counted?: (gap: SweptGap) => void;
	readonly parkings?: readonly ParkingSweep[];
	readonly expired?: (expiry: ParkedExpiry) => void;
}

/** Deletes `key` just before the connection's first `command`, as a retire on another instance would. */
function deletingBefore(
	connection: RedisConnection,
	command: keyof RedisConnection & string,
	key: string,
): RedisConnection {
	return beforeFirst(connection, command, () => connection.del(key));
}

/** Runs `action` once, just before the connection's first `command`. */
function beforeFirst(
	connection: RedisConnection,
	command: keyof RedisConnection & string,
	action: () => Promise<unknown>,
): RedisConnection {
	let ran = false;
	return intercepting(connection, command, async (original, ...args) => {
		if (!ran) {
			ran = true;
			await action();
		}
		return original(...args);
	});
}

/** Lets the sweep's first transaction run, and fails every later one as a sweep that died would. */
function diesAfterFirstTrim(
	transactions: RedisTransactions,
): RedisTransactions {
	let runs = 0;
	return intercepting(transactions, "runSweepWork", (original, ...args) => {
		runs += 1;
		return runs === 1
			? original(...args)
			: Promise.reject(new Error("the sweep died"));
	});
}

/**
 * Removes every intent of the topic around one command of each count, as a
 * sweep that settles them would.
 */
function settlingAround(
	connection: RedisConnection,
	settle: () => Promise<unknown>,
	moment: { command: "watch" | "xRange"; when: "before" | "after" },
): RedisConnection {
	return intercepting(connection, moment.command, async (original, ...args) => {
		if (moment.when === "before") await settle();
		const reply = await original(...args);
		if (moment.when === "after") await settle();
		return reply;
	});
}

/** Runs `action` on the call numbered `call` alone. */
function onCall(
	call: number,
	action: () => Promise<unknown>,
): () => Promise<unknown> {
	let calls = 0;
	return async () => {
		calls += 1;
		if (calls === call) await action();
	};
}

function exact(count: number): GapCount {
	return { count, bound: "exact" };
}

function atMost(count: number): GapCount {
	return { count, bound: "atMost" };
}

describe(RedisRetentionSweep, () => {
	const connections = new OpenedConnections();
	let control: RedisConnection;
	let transaction: RedisConnection;
	let retention: RedisRetentionSweep;
	let proxy: FaultProxy;
	let proxied: RedisConnection;
	let held: RedisRetentionSweep;

	beforeAll(async () => {
		proxy = await FaultProxy.start(brokerUrl());
		[control, transaction, proxied] = await Promise.all([
			connections.open("sweep-test"),
			connections.open("sweep-test-transaction"),
			connections.open("sweep-test-held", proxy.url),
		]);
		retention = new RedisRetentionSweep(
			control,
			new RedisTransactions(transaction),
			INSTANCE_ID,
		);
		held = new RedisRetentionSweep(
			control,
			new RedisTransactions(proxied),
			INSTANCE_ID,
		);
	});

	afterAll(async () => {
		await connections.close();
		proxy.close();
	});

	/**
	 * Runs `sweep`, holds the transaction of its chunk numbered `chunk` at the
	 * fault proxy before its EXEC reaches the server, makes `write` from
	 * another connection, and lets the transaction through. On the held
	 * sweep's connection only a chunk's transaction carries an XTRIM.
	 */
	async function whileChunkHeld<T>(
		chunk: number,
		write: () => Promise<unknown>,
		sweep: () => Promise<T>,
	): Promise<T> {
		let reached = proxy.stallOn("XTRIM");
		const swept = sweep();
		for (let passed = 1; passed < chunk; passed += 1) {
			await reached;
			proxy.resume();
			reached = proxy.stallOn("XTRIM");
		}
		await reached;
		try {
			await write();
		} finally {
			proxy.resume();
		}
		return swept;
	}

	/** Runs `sweep`, making `write` while each of its chunk transactions is held, and counts the held transactions. */
	async function whileEveryChunkHeld<T>(
		write: () => Promise<unknown>,
		sweep: () => Promise<T>,
	): Promise<{ outcome: PromiseSettledResult<T>; held: number }> {
		let heldCount = 0;
		const swept = Promise.allSettled([sweep()]).then(([outcome]) => outcome);
		for (;;) {
			const next = await Promise.race([
				proxy.stallOn("XTRIM").then(() => "held" as const),
				swept.then(() => "ended" as const),
			]);
			if (next === "ended") {
				proxy.resume();
				return { outcome: await swept, held: heldCount };
			}
			heldCount += 1;
			try {
				await write();
			} finally {
				proxy.resume();
			}
		}
	}

	function charge(topic: Topic): SubscriptionAddress {
		return billingSubscription(topic, "charge");
	}

	function billingSubscription(
		topic: Topic,
		name: string,
	): SubscriptionAddress {
		return new SubscriptionAddress({ topic, namespace: "billing", name });
	}

	function uniqueTopic(): Topic {
		return new Topic(`orders.${random.id()}`);
	}

	async function stored(
		topic: Topic,
		storedAtMs: readonly number[] = STORED_AT_MS,
	): Promise<string[]> {
		const ids: string[] = [];
		for (const ms of storedAtMs)
			ids.push(
				await control.xAdd(topicStreamKey(topic), `${ms}-0`, {
					envelope: `${ms}`,
				}),
			);
		return ids;
	}

	async function group(
		topic: Topic,
		name: string,
		progress: { read: number; acknowledged: number },
	): Promise<void> {
		await control.xGroupCreate(
			topicStreamKey(topic),
			groupName(billingSubscription(topic, name)),
			"0",
		);
		await read(topic, name, progress);
	}

	async function read(
		topic: Topic,
		name: string,
		progress: { read: number; acknowledged: number },
	): Promise<void> {
		const stream = topicStreamKey(topic);
		const group = groupName(billingSubscription(topic, name));
		if (progress.read === 0) return;

		const reply = await control.xReadGroup(
			group,
			"competing",
			{ key: stream, id: ">" },
			{ COUNT: progress.read },
		);
		const read = (reply ?? []).flatMap(({ messages }) =>
			messages.map(({ id }) => id),
		);
		if (progress.acknowledged > 0)
			await control.xAck(stream, group, read.slice(0, progress.acknowledged));
	}

	/** Creates the position of a `from: "retained"` subscription through the topology store, as a declaration on another instance does. */
	async function retainedStart(topic: Topic, name: string): Promise<void> {
		const subscription = new Subscription({
			topic,
			namespace: "billing",
			name,
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
			from: "retained",
		});
		await new RedisTopologyStore(
			control,
			new RedisTransactions(transaction),
			"0123456789abcdef",
		).createPosition(subscription, "retained");
	}

	async function monitored(work: () => Promise<void>): Promise<string[]> {
		await using monitoring = new OpenedConnections();
		const monitor = await monitoring.open("sweep-test-monitor");
		const marker = `sweep-test-end-${random.id()}`;
		const ended = Promise.withResolvers<void>();
		const commands: string[] = [];
		await monitor.monitor((line) => {
			commands.push(line);
			if (line.includes(marker)) ended.resolve();
		});

		await work();
		await control.echo(marker);
		await ended.promise;

		return commands;
	}

	function sweepOf(
		topic: Topic,
		{
			strategy = "window",
			cutoffMs = CUTOFF_MS,
			periodMs = PERIOD_MS,
			signal = new AbortController().signal,
			by = retention,
			counted = () => {},
			parkings = [],
			expired = () => {},
		}: SweepOptions = {},
	) {
		const sweep: TopicSweep = {
			topic,
			strategy,
			cutoffMs,
			periodMs,
			signal,
			counted,
			parkings,
			expired,
		};
		return by.sweep(sweep);
	}

	async function reported(
		topic: Topic,
		options: SweepOptions = {},
	): Promise<SweptGap[]> {
		const counted: SweptGap[] = [];
		await sweepOf(topic, {
			...options,
			counted: (gap) => counted.push(gap),
		});
		return counted;
	}

	/** Puts three redriven messages on the route of `charge`, which its group acknowledges as told. */
	async function redriven(
		topic: Topic,
		route: { group: boolean; acknowledged: number },
	): Promise<string> {
		const stream = redriveStreamKey(charge(topic));
		await control.sAdd(subscriptionIndexKey(topic), "billing:charge");
		for (const ms of [1_000, 2_000, 3_000])
			await control.xAdd(stream, `${ms}-0`, { envelope: `${ms}` });
		if (!route.group) return stream;

		await control.xGroupCreate(stream, "billing:charge", "0");
		const reply = await control.xReadGroup(
			"billing:charge",
			"competing",
			{ key: stream, id: ">" },
			{ COUNT: route.acknowledged },
		);
		const read = (reply ?? []).flatMap(({ messages }) =>
			messages.map(({ id }) => id),
		);
		await control.xAck(stream, "billing:charge", read);
		return stream;
	}

	async function idsOf(stream: string): Promise<string[]> {
		const entries = await control.xRange(stream, "-", "+");
		return (entries ?? []).map(({ id }) => id);
	}

	async function intentWritten(topic: Topic): Promise<void> {
		await control.xAdd(sweepIntentKey(topic), "*", { trimmed: "topic" });
	}

	async function intentWrittenAgo(topic: Topic, ageMs: number): Promise<void> {
		const [seconds] = await control.time();
		await control.xAdd(
			sweepIntentKey(topic),
			`${Number(seconds) * 1000 - ageMs}-*`,
			{ trimmed: "topic" },
		);
	}

	/** Waits until the server's time is more than twice the short period past each intent of the topic, when a sweep reads them as dead. */
	async function intentsOutlived(topic: Topic): Promise<void> {
		const intents = await control.xRange(sweepIntentKey(topic), "-", "+");
		const lastAtMs = Math.max(
			...(intents ?? []).map(({ id }) => Number.parseInt(id, 10)),
		);
		await pollUntil(
			"every intent is older than twice the period",
			async () => {
				const [seconds, micros] = await control.time();
				const nowMs =
					Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
				return nowMs - 2 * SHORT_PERIOD_MS > lastAtMs;
			},
			5_000,
			systemClock,
		);
	}

	/** Releases the topic's sweep lock, as the end of the period it was taken for does. */
	async function periodPassed(topic: Topic): Promise<void> {
		await control.del(sweepLockKey(topic));
	}

	async function remaining(topic: Topic): Promise<string[]> {
		const entries = await control.xRange(topicStreamKey(topic), "-", "+");
		return (entries ?? []).map(({ id }) => id);
	}

	function audit(topic: Topic): SubscriptionAddress {
		return new SubscriptionAddress({
			topic,
			namespace: "billing",
			name: "audit",
		});
	}

	/** Puts a parked message on the parking of `subscription` at each millisecond given. */
	async function parked(
		subscription: SubscriptionAddress,
		parkedAtMs: readonly number[] = STORED_AT_MS,
	): Promise<string[]> {
		const ids: string[] = [];
		for (const ms of parkedAtMs)
			ids.push(
				await control.xAdd(parkingStreamKey(subscription), `${ms}-0`, {
					envelope: `${ms}`,
				}),
			);
		return ids;
	}

	async function expiredOf(
		topic: Topic,
		name: string,
	): Promise<ParkedExpiryTotals | undefined> {
		const gaps = await retention.gaps(topic);
		return gaps.find(({ subscription }) => subscription.name === name)?.parked;
	}

	async function parkingIntentWrittenAgo(
		subscription: SubscriptionAddress,
		ageMs: number,
	): Promise<void> {
		const [seconds] = await control.time();
		await control.xAdd(
			sweepIntentKey(subscription.topic),
			`${Number(seconds) * 1000 - ageMs}-*`,
			{ park: `${subscription.namespace}:${subscription.name}` },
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
		const ids = await stored(topic);

		await sweepOf(topic);

		expect(await remaining(topic)).toEqual(ids.slice(3));
	});

	it("removes what the topic stored inside the cutoff's millisecond", async () => {
		const topic = uniqueTopic();
		const ids = await stored(topic);

		await sweepOf(topic, { cutoffMs: CUTOFF_MS + 0.5 });

		expect(await remaining(topic)).toEqual(ids.slice(4));
	});

	it("counts what a subscription had yet to receive as never delivered", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });

		await sweepOf(topic);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			neverDelivered: exact(3),
		});
	});

	it("counts what a subscription held as removed while pending", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 3, acknowledged: 1 });

		await sweepOf(topic);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			removedWhilePending: exact(2),
		});
	});

	it("counts nothing for a subscription that acknowledged what was removed", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 5, acknowledged: 5 });

		await sweepOf(topic);

		expect(await totalsOf(topic, "charge")).toBeUndefined();
	});

	it("counts each subscription by its own position when one stands inside what was removed", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 2, acknowledged: 2 });
		await group(topic, "audit", { read: 0, acknowledged: 0 });

		await sweepOf(topic);

		expect({
			charge: await totalsOf(topic, "charge"),
			audit: await totalsOf(topic, "audit"),
			remaining: (await remaining(topic)).length,
		}).toEqual({
			charge: { ...NOTHING, neverDelivered: exact(1) },
			audit: { ...NOTHING, neverDelivered: exact(3) },
			remaining: 2,
		});
	});

	it("adds what each broadcast instance had yet to receive to its subscription's totals, with no field of the instance's own", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		for (const instanceId of ["00000000000000aa", "00000000000000bb"])
			await control.xGroupCreate(
				topicStreamKey(topic),
				instancePositionGroup({ subscription: charge(topic), instanceId }),
				"0",
			);

		await sweepOf(topic);

		expect(await control.hGetAll(gapsKey(topic))).toEqual({
			"billing:charge:never": "6",
			"counted-deletion": "0-0",
		});
	});

	it("counts each held message once when it removes them over several chunks", async () => {
		const topic = uniqueTopic();
		const held = Array.from({ length: 250 }, (_, index) => index + 1);
		await stored(topic, held);
		await group(topic, "charge", { read: held.length, acknowledged: 0 });

		await sweepOf(topic, { cutoffMs: held.length + 1 });

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			removedWhilePending: exact(held.length),
		});
	});

	it("counts at most what a subscription did not hold when it reads into a chunk while the chunk runs", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });

		await whileChunkHeld(
			SECOND_CHUNK,
			() => read(topic, "charge", { read: 2, acknowledged: 1 }),
			() => sweepOf(topic, { by: held }),
		);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			neverDelivered: atMost(2),
			removedWhilePending: exact(1),
		});
	});

	it("counts nothing for a subscription that reads past a chunk while the chunk runs", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });

		await whileChunkHeld(
			SECOND_CHUNK,
			() => read(topic, "charge", { read: 4, acknowledged: 3 }),
			() => sweepOf(topic, { by: held }),
		);

		expect(await totalsOf(topic, "charge")).toBeUndefined();
	});

	it("counts nothing for a subscription that reads past what a chunk leaves while the chunk runs", async () => {
		const topic = uniqueTopic();
		await stored(topic, NODE_AND_A_HALF_MS);
		await group(topic, "charge", { read: 0, acknowledged: 0 });

		await whileChunkHeld(
			1,
			() => read(topic, "charge", { read: 120, acknowledged: 120 }),
			() => sweepOf(topic, { by: held, cutoffMs: 121 }),
		);

		expect(await totalsOf(topic, "charge")).toBeUndefined();
	});

	it("counts what a retained subscription declared while a chunk runs had yet to receive as never delivered", async () => {
		const topic = uniqueTopic();
		await stored(topic);

		await whileChunkHeld(
			SECOND_CHUNK,
			() => retainedStart(topic, "label"),
			() => sweepOf(topic, { by: held }),
		);

		expect(await totalsOf(topic, "label")).toEqual({
			...NOTHING,
			neverDelivered: exact(3),
		});
	});

	it("gives up a sweep whose chunk a retained start aborts more than 10 times", async () => {
		const topic = uniqueTopic();
		await stored(topic);

		const { outcome, held: attempts } = await whileEveryChunkHeld(
			() => control.incr(retainedStartsKey(topic)),
			() => sweepOf(topic, { by: held }),
		);

		expect({ outcome, attempts }).toEqual({
			outcome: { status: "rejected", reason: expect.any(WatchError) },
			attempts: 11,
		});
	});

	it("retries no chunk that fails for another reason", async () => {
		const topic = uniqueTopic();
		await stored(topic);

		const { outcome, held: attempts } = await whileEveryChunkHeld(
			() =>
				control
					.multi()
					.del(topicStreamKey(topic))
					.set(topicStreamKey(topic), "not a stream")
					.exec(),
			() => sweepOf(topic, { by: held }),
		);

		expect({ outcome, attempts }).toEqual({
			outcome: { status: "rejected", reason: expect.any(MultiErrorReply) },
			attempts: 1,
		});
	});

	it("trims in bounded chunks and reads no message of the topic", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });
		const commands = await monitored(() => sweepOf(topic));

		const onTopic = commands
			.filter((line) => line.includes(`"${topicStreamKey(topic)}"`))
			.map((line) => line.slice(line.indexOf("] ") + 2));

		expect({
			reads: onTopic.filter((line) =>
				/^"(XRANGE|XREVRANGE|XREAD|XREADGROUP)"/i.test(line),
			),
			trims: onTopic.filter((line) => /^"XTRIM"/i.test(line)),
		}).toEqual({
			reads: [],
			trims: [
				`"XTRIM" "${topicStreamKey(topic)}" "MINID" "~" "4000-0" "LIMIT" "10000"`,
				`"XTRIM" "${topicStreamKey(topic)}" "MINID" "4000-0"`,
			],
		});
	});

	it.each(["window", "untilAcknowledged"] as const)(
		"reads no message of the topic or of its redrive routes while it trims them, under the %s strategy",
		async (strategy) => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 2, acknowledged: 1 });
			const route = await redriven(topic, { group: true, acknowledged: 1 });
			const commands = await monitored(() => sweepOf(topic, { strategy }));

			const onStreams = commands
				.filter(
					(line) =>
						line.includes(`"${topicStreamKey(topic)}"`) ||
						line.includes(`"${route}"`),
				)
				.map((line) => line.slice(line.indexOf("] ") + 2));

			expect({
				reads: onStreams.filter((line) =>
					/^"(XRANGE|XREVRANGE|XREAD|XREADGROUP)"/i.test(line),
				),
				trimsRoute: onStreams.some((line) =>
					line.startsWith(`"XTRIM" "${route}"`),
				),
			}).toEqual({ reads: [], trimsRoute: true });
		},
	);

	it("ignores a cause it does not know, as a newer version may write one", async () => {
		const topic = uniqueTopic();
		await control.hSet(gapsKey(topic), {
			"billing:charge:never": 1,
			"billing:charge:later": 5,
		});

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			neverDelivered: exact(1),
		});
	});

	it("adds each sweep's counts to the totals", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });
		await sweepOf(topic);
		await periodPassed(topic);

		await sweepOf(topic, { cutoffMs: CUTOFF_MS + 1 });

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			neverDelivered: exact(4),
		});
	});

	it("totals an exact count and an upper bound as at most their sum", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });
		await sweepOf(topic, { cutoffMs: 2_000 });
		await periodPassed(topic);

		await whileChunkHeld(
			SECOND_CHUNK,
			() => read(topic, "charge", { read: 2, acknowledged: 1 }),
			() => sweepOf(topic, { by: held }),
		);

		expect(await totalsOf(topic, "charge")).toEqual({
			...NOTHING,
			neverDelivered: atMost(2),
			removedWhilePending: exact(1),
		});
	});

	it("reports each count it adds to a subscription's totals as the chunk that counted it lands", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 1, acknowledged: 0 });

		const counted = await reported(topic);

		expect(counted).toEqual([
			{
				subscription: charge(topic),
				cause: "removed-while-pending",
				...exact(1),
			},
			{ subscription: charge(topic), cause: "never-delivered", ...exact(2) },
		]);
	});

	it("reports a count it can only bound as at most that count", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });

		const counted = await whileChunkHeld(
			SECOND_CHUNK,
			() => read(topic, "charge", { read: 2, acknowledged: 1 }),
			() => reported(topic, { by: held }),
		);

		expect(counted).toEqual([
			{ subscription: charge(topic), cause: "never-delivered", ...atMost(2) },
			{
				subscription: charge(topic),
				cause: "removed-while-pending",
				...exact(1),
			},
		]);
	});

	it("leaves no intent behind once its counts are written", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		await group(topic, "charge", { read: 0, acknowledged: 0 });

		await sweepOf(topic);

		expect(await control.xLen(sweepIntentKey(topic))).toBe(0);
	});

	it("sweeps a topic with no stream without failing", async () => {
		const topic = uniqueTopic();

		await sweepOf(topic);

		expect(await retention.gaps(topic)).toEqual([]);
	});

	it("keeps what the subscriptions of a window topic acknowledged inside its age", async () => {
		const topic = uniqueTopic();
		const ids = await stored(topic);
		await group(topic, "charge", { read: 5, acknowledged: 5 });

		await sweepOf(topic, { cutoffMs: 0 });

		expect(await remaining(topic)).toEqual(ids);
	});

	describe("when its topic keeps messages until every subscription acknowledges them", () => {
		it("removes what every subscription acknowledged, inside its age", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 5, acknowledged: 3 });

			await sweepOf(topic, { strategy: "untilAcknowledged", cutoffMs: 0 });

			expect(await remaining(topic)).toEqual(ids.slice(3));
		});

		it("removes nothing once its period has passed", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 5, acknowledged: 3 });

			await sweepOf(topic, {
				strategy: "untilAcknowledged",
				cutoffMs: 0,
				signal: AbortSignal.abort(),
			});

			expect(await remaining(topic)).toEqual(ids);
		});

		it("removes everything when the topic has no subscription", async () => {
			const topic = uniqueTopic();
			await stored(topic);

			await sweepOf(topic, { strategy: "untilAcknowledged", cutoffMs: 0 });

			expect(await remaining(topic)).toEqual([]);
		});

		it("sweeps a topic with no stream without failing", async () => {
			const topic = uniqueTopic();

			await sweepOf(topic, { strategy: "untilAcknowledged" });

			expect(await retention.gaps(topic)).toEqual([]);
		});
	});

	describe("when a subscription's redrive route holds messages", () => {
		it("removes what the route's group acknowledged", async () => {
			const topic = uniqueTopic();
			const route = await redriven(topic, { group: true, acknowledged: 2 });

			await sweepOf(topic, { cutoffMs: 0 });

			expect(await idsOf(route)).toEqual(["3000-0"]);
		});

		it("removes nothing from the route once its period has passed", async () => {
			const topic = uniqueTopic();
			const route = await redriven(topic, { group: true, acknowledged: 2 });

			await sweepOf(topic, { cutoffMs: 0, signal: AbortSignal.abort() });

			expect(await idsOf(route)).toEqual(["1000-0", "2000-0", "3000-0"]);
		});

		it("keeps everything the route holds while its group is missing", async () => {
			const topic = uniqueTopic();
			const route = await redriven(topic, { group: false, acknowledged: 0 });

			await sweepOf(topic, { cutoffMs: 0 });

			expect(await idsOf(route)).toEqual(["1000-0", "2000-0", "3000-0"]);
		});

		it("sweeps a subscription with no route without failing", async () => {
			const topic = uniqueTopic();
			await control.sAdd(subscriptionIndexKey(topic), "billing:charge");

			await sweepOf(topic, { cutoffMs: 0 });

			expect(await retention.gaps(topic)).toEqual([]);
		});
	});

	describe("when an earlier sweep died between its trim and its count", () => {
		const dying = () =>
			new RedisRetentionSweep(
				control,
				diesAfterFirstTrim(new RedisTransactions(transaction)),
				INSTANCE_ID,
			);

		it("settles that sweep's intent as a gap of unknown size for each subscription with a position once twice the period has passed", async () => {
			const topic = uniqueTopic();
			await stored(topic, NODE_AND_A_HALF_MS);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await group(topic, "audit", { read: 150, acknowledged: 150 });
			await control.xGroupCreate(topicStreamKey(topic), "inspector", "0");
			await rejectionOf(
				sweepOf(topic, {
					by: dying(),
					cutoffMs: 121,
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			const leftByTheDeadSweep = await control.xLen(topicStreamKey(topic));
			await intentsOutlived(topic);

			await sweepOf(topic, { cutoffMs: 121, periodMs: SHORT_PERIOD_MS });

			expect({
				leftByTheDeadSweep,
				charge: await totalsOf(topic, "charge"),
				audit: await totalsOf(topic, "audit"),
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({
				leftByTheDeadSweep: 50,
				charge: { ...NOTHING, neverDelivered: exact(20), unknown: 1 },
				audit: { ...NOTHING, unknown: 1 },
				intents: 0,
			});
		});

		it("settles that sweep's intent as one gap of unknown size of a broadcast subscription, whatever number of instances it has", async () => {
			const topic = uniqueTopic();
			await stored(topic, NODE_AND_A_HALF_MS);
			for (const instanceId of ["00000000000000aa", "00000000000000bb"])
				await control.xGroupCreate(
					topicStreamKey(topic),
					instancePositionGroup({ subscription: charge(topic), instanceId }),
					"0",
				);
			await rejectionOf(
				sweepOf(topic, {
					by: dying(),
					cutoffMs: 121,
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			await intentsOutlived(topic);

			await sweepOf(topic, { cutoffMs: 121, periodMs: SHORT_PERIOD_MS });

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				neverDelivered: exact(40),
				unknown: 1,
			});
		});

		it("settles that sweep's intent with no gap when a retire deletes the topic stream as it settles", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await rejectionOf(
				sweepOf(topic, {
					by: dying(),
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			await intentsOutlived(topic);
			const retired = new RedisRetentionSweep(
				control,
				new RedisTransactions(
					deletingBefore(transaction, "xInfoGroups", topicStreamKey(topic)),
				),
				INSTANCE_ID,
			);

			const ended = await sweepOf(topic, {
				by: retired,
				periodMs: SHORT_PERIOD_MS,
			}).then(
				() => "ended",
				(failure) => failure,
			);

			expect({
				ended,
				charge: await totalsOf(topic, "charge"),
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({ ended: "ended", charge: undefined, intents: 0 });
		});

		it("reports the gap of unknown size it settles for each subscription", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 5, acknowledged: 5 });
			await rejectionOf(
				sweepOf(topic, {
					by: dying(),
					periodMs: SHORT_PERIOD_MS,
				}),
			);
			await intentsOutlived(topic);

			const counted = await reported(topic, { periodMs: SHORT_PERIOD_MS });

			expect(counted).toEqual([
				{
					subscription: charge(topic),
					cause: "unknown",
					count: 1,
					bound: "unknown",
				},
			]);
		});

		it("settles every intent it left, however many", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 5, acknowledged: 5 });
			for (let intent = 0; intent < 250; intent += 1)
				await intentWrittenAgo(topic, 3 * PERIOD_MS);

			await sweepOf(topic);

			expect({
				charge: await totalsOf(topic, "charge"),
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({ charge: { ...NOTHING, unknown: 250 }, intents: 0 });
		});

		it("leaves its intents to a later sweep once its own period has passed", async () => {
			const topic = uniqueTopic();
			await intentWrittenAgo(topic, 3 * PERIOD_MS);

			await sweepOf(topic, { signal: AbortSignal.abort() });

			expect(await control.xLen(sweepIntentKey(topic))).toBe(1);
		});

		it("leaves the intent of a sweep that may still run", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await intentWrittenAgo(topic, 1.5 * PERIOD_MS);

			await sweepOf(topic);

			expect({
				charge: await totalsOf(topic, "charge"),
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({
				charge: { ...NOTHING, neverDelivered: exact(3) },
				intents: 1,
			});
		});
	});

	describe("when another sweep settles each intent before this one commits it", () => {
		it.each([
			["before this one reads it", "watch", "before"],
			["after this one reads it", "xRange", "after"],
		] as const)(
			"records and reports nothing of what the other settled %s",
			async (_, command, when) => {
				const topic = uniqueTopic();
				await stored(topic);
				await group(topic, "charge", { read: 0, acknowledged: 0 });
				await intentWrittenAgo(topic, 3 * PERIOD_MS);
				const settled = new RedisRetentionSweep(
					control,
					new RedisTransactions(
						settlingAround(
							transaction,
							() => control.del(sweepIntentKey(topic)),
							{ command, when },
						),
					),
					INSTANCE_ID,
				);

				const counted = await reported(topic, { by: settled });

				expect({
					totals: await totalsOf(topic, "charge"),
					counted,
				}).toEqual({ totals: undefined, counted: [] });
			},
		);

		it.each([
			["before this one reads it", "watch", "before"],
			["after this one reads it", "xRange", "after"],
		] as const)(
			"records and reports no expired parked messages of what the other settled %s",
			async (_, command, when) => {
				const topic = uniqueTopic();
				await parked(charge(topic));
				const settled = new RedisRetentionSweep(
					control,
					new RedisTransactions(
						settlingAround(
							transaction,
							() => control.del(sweepIntentKey(topic)),
							{ command, when },
						),
					),
					INSTANCE_ID,
				);
				const expired: ParkedExpiry[] = [];

				await sweepOf(topic, {
					by: settled,
					parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
					expired: (expiry) => expired.push(expiry),
				});

				expect({
					parked: await expiredOf(topic, "charge"),
					expired,
				}).toEqual({ parked: undefined, expired: [] });
			},
		);
	});

	describe("when another sweep writes an intent of its own as this one commits its counts", () => {
		it("records its counts all the same", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			const contended = new RedisRetentionSweep(
				control,
				new RedisTransactions(
					settlingAround(
						transaction,
						onCall(SECOND_CHUNK, () => intentWritten(topic)),
						{ command: "xRange", when: "after" },
					),
				),
				INSTANCE_ID,
			);

			await sweepOf(topic, { by: contended });

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				neverDelivered: exact(3),
			});
		});

		it("records its expired parked messages all the same", async () => {
			const topic = uniqueTopic();
			await parked(charge(topic));
			const contended = new RedisRetentionSweep(
				control,
				new RedisTransactions(
					settlingAround(
						transaction,
						onCall(SECOND_CHUNK, () => intentWritten(topic)),
						{ command: "xRange", when: "after" },
					),
				),
				INSTANCE_ID,
			);

			await sweepOf(topic, {
				by: contended,
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			});

			expect(await expiredOf(topic, "charge")).toEqual({
				expired: 3,
				unknown: 0,
			});
		});

		it("gives up a sweep whose count write other intents abort more than 10 times", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			let attempts = 0;
			const contended = new RedisRetentionSweep(
				control,
				new RedisTransactions(
					settlingAround(
						transaction,
						async () => {
							attempts += 1;
							await intentWritten(topic);
						},
						{ command: "xRange", when: "after" },
					),
				),
				INSTANCE_ID,
			);

			const failure = await sweepOf(topic, { by: contended }).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect({ failure, attempts }).toEqual({
				failure: expect.any(WatchError),
				attempts: 11,
			});
		});
	});

	describe("when a subscription's parking holds messages past its parking age", () => {
		it("removes each parked message stored before the parking's cutoff", async () => {
			const topic = uniqueTopic();
			const ids = await parked(charge(topic));

			await sweepOf(topic, {
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			});

			expect(await idsOf(parkingStreamKey(charge(topic)))).toEqual(
				ids.slice(3),
			);
		});

		it("adds what it removed to the subscription's expired parked messages and leaves no intent behind", async () => {
			const topic = uniqueTopic();
			await parked(charge(topic));

			await sweepOf(topic, {
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			});

			expect({
				gaps: await retention.gaps(topic),
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({
				gaps: [
					{
						subscription: charge(topic),
						totals: NOTHING,
						parked: { expired: 3, unknown: 0 },
					},
				],
				intents: 0,
			});
		});

		it("reports each count it adds to a subscription's expired parked messages once it lands", async () => {
			const topic = uniqueTopic();
			await parked(charge(topic));
			const expired: ParkedExpiry[] = [];

			await sweepOf(topic, {
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
				expired: (expiry) => expired.push(expiry),
			});

			expect(expired).toEqual([
				{ subscription: charge(topic), count: 3, bound: "exact" },
			]);
		});

		it("sweeps each subscription's parking at its own cutoff", async () => {
			const topic = uniqueTopic();
			await parked(charge(topic));
			await parked(audit(topic));

			await sweepOf(topic, {
				parkings: [
					{ subscription: charge(topic), cutoffMs: 2_000 },
					{ subscription: audit(topic), cutoffMs: 5_000 },
				],
			});

			expect({
				charge: await expiredOf(topic, "charge"),
				audit: await expiredOf(topic, "audit"),
			}).toEqual({
				charge: { expired: 1, unknown: 0 },
				audit: { expired: 4, unknown: 0 },
			});
		});

		it("adds each sweep's expired parked messages to the totals", async () => {
			const topic = uniqueTopic();
			await parked(charge(topic));
			await sweepOf(topic, {
				parkings: [{ subscription: charge(topic), cutoffMs: 2_000 }],
			});
			await periodPassed(topic);

			await sweepOf(topic, {
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			});

			expect(await expiredOf(topic, "charge")).toEqual({
				expired: 3,
				unknown: 0,
			});
		});

		it("trims the parking in bounded chunks until one removes nothing, then exactly", async () => {
			const topic = uniqueTopic();
			await parked(charge(topic), NODE_AND_A_HALF_MS);
			const commands = await monitored(() =>
				sweepOf(topic, {
					parkings: [{ subscription: charge(topic), cutoffMs: 121 }],
				}),
			);

			const parking = parkingStreamKey(charge(topic));
			const trims = commands
				.map((line) => line.slice(line.indexOf("] ") + 2))
				.filter((line) => line.startsWith(`"XTRIM" "${parking}"`));

			expect({
				trims,
				remaining: (await idsOf(parking)).length,
				expired: await expiredOf(topic, "charge"),
			}).toEqual({
				trims: [
					`"XTRIM" "${parking}" "MINID" "~" "121-0" "LIMIT" "10000"`,
					`"XTRIM" "${parking}" "MINID" "~" "121-0" "LIMIT" "10000"`,
					`"XTRIM" "${parking}" "MINID" "121-0"`,
				],
				remaining: 30,
				expired: { expired: 120, unknown: 0 },
			});
		});

		it("sweeps a subscription with no parking without creating one", async () => {
			const topic = uniqueTopic();

			await sweepOf(topic, {
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			});

			expect({
				parking: await control.exists(parkingStreamKey(charge(topic))),
				gaps: await retention.gaps(topic),
			}).toEqual({ parking: 0, gaps: [] });
		});

		it("removes nothing from the parking when its period has passed before it starts", async () => {
			const topic = uniqueTopic();
			const ids = await parked(charge(topic));
			const ended = new AbortController();
			ended.abort();

			await sweepOf(topic, {
				signal: ended.signal,
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			});

			expect(await idsOf(parkingStreamKey(charge(topic)))).toEqual(ids);
		});
	});

	describe("when an earlier sweep died between a parking trim and its count", () => {
		it("settles that intent as an unknown number of expired parked messages for the subscription it names alone", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 5, acknowledged: 5 });
			await group(topic, "audit", { read: 5, acknowledged: 5 });
			await parkingIntentWrittenAgo(charge(topic), 3 * SHORT_PERIOD_MS);
			const expired: ParkedExpiry[] = [];

			const counted = await reported(topic, {
				periodMs: SHORT_PERIOD_MS,
				expired: (expiry) => expired.push(expiry),
			});

			expect({
				charge: await expiredOf(topic, "charge"),
				audit: await expiredOf(topic, "audit"),
				counted,
				expired,
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({
				charge: { expired: 0, unknown: 1 },
				audit: undefined,
				counted: [],
				expired: [{ subscription: charge(topic), count: 1, bound: "unknown" }],
				intents: 0,
			});
		});
	});

	/** Rules that refuse every trim but those of `stream`. */
	function trimOnly(stream: string): readonly string[] {
		return ["~*", "&*", "+@all", "-xtrim", `(~${stream} +xtrim)`];
	}

	/** How often the server refused `user` a command on `key`. */
	async function deniedOn({
		user,
		key,
	}: {
		readonly user: string;
		readonly key: string;
	}): Promise<number> {
		const entries = await control.aclLog();
		return entries
			.filter(({ username, object }) => username === user && object === key)
			.reduce((total, { count }) => total + Number(count), 0);
	}

	async function sweepAs(rules: readonly string[]): Promise<
		AsyncDisposable & {
			readonly by: RedisRetentionSweep;
			readonly name: string;
		}
	> {
		const name = `sweep-test-${random.id()}`;
		await control.aclSetUser(name, ["on", `>${name}`, ...rules]);
		const url = new URL(brokerUrl());
		url.username = name;
		url.password = name;
		const own = new OpenedConnections();
		return {
			by: new RedisRetentionSweep(
				await own.open(`${name}-control`, url.toString()),
				new RedisTransactions(
					await own.open(`${name}-transaction`, url.toString()),
				),
				INSTANCE_ID,
			),
			name,
			[Symbol.asyncDispose]: async () => {
				await own.close();
				await control.aclDelUser(name);
			},
		};
	}

	describe("when its user may not trim the topic", () => {
		it("refuses the sweep for permission, keeping the server's error, and removes and counts nothing", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await using user = await sweepAs(["~*", "&*", "+@all", "-xtrim"]);

			const refusal = await sweepOf(topic, { by: user.by }).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				refusal,
				remaining: await remaining(topic),
				gaps: await retention.gaps(topic),
				intents: await control.xLen(sweepIntentKey(topic)),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
					cause: expect.objectContaining({
						constructor: SimpleError,
						message: expect.stringMatching(/^NOPERM /),
					}),
				}),
				remaining: ids,
				gaps: [],
				intents: 0,
			});
		});

		it("leaves the topic's sweep lock to another instance", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await using user = await sweepAs(["~*", "&*", "+@all", "-xtrim"]);

			await rejectionOf(sweepOf(topic, { by: user.by }));

			expect(await control.exists(sweepLockKey(topic))).toBe(0);
		});

		it("expires the parked messages of a parking it may trim all the same", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await parked(charge(topic));
			await using user = await sweepAs(
				trimOnly(parkingStreamKey(charge(topic))),
			);

			const refusal = await sweepOf(topic, {
				by: user.by,
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			}).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				refusal,
				remaining: await remaining(topic),
				parked: await expiredOf(topic, "charge"),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: ids,
				parked: { expired: 3, unknown: 0 },
			});
		});

		it("skips the refused trim on its later sweeps and reports no refusal again", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await using user = await sweepAs(
				trimOnly(parkingStreamKey(charge(topic))),
			);
			await rejectionOf(sweepOf(topic, { by: user.by }));

			const later = await sweepOf(topic, { by: user.by }).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				later,
				refusedTrims: await deniedOn({
					user: user.name,
					key: topicStreamKey(topic),
				}),
			}).toEqual({ later: "swept", refusedTrims: 1 });
		});

		it("leaves the topic's sweep lock to another instance on its later sweeps", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await using user = await sweepAs(
				trimOnly(parkingStreamKey(charge(topic))),
			);
			await rejectionOf(sweepOf(topic, { by: user.by }));

			await sweepOf(topic, { by: user.by });

			expect(await control.exists(sweepLockKey(topic))).toBe(0);
		});
	});

	describe("when its user may not trim a parking", () => {
		it("trims the topic all the same", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			const parkedIds = await parked(charge(topic));
			await using user = await sweepAs(trimOnly(topicStreamKey(topic)));

			const refusal = await sweepOf(topic, {
				by: user.by,
				parkings: [{ subscription: charge(topic), cutoffMs: CUTOFF_MS }],
			}).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				refusal,
				remaining: await remaining(topic),
				parked: await idsOf(parkingStreamKey(charge(topic))),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: ids.slice(3),
				parked: parkedIds,
			});
		});
	});

	describe("when its user may not read the consumers of a broadcast group", () => {
		const DENIED = ["~*", "&*", "+@all", "-xinfo|consumers"];

		it("refuses the observation for permission once, then observes nothing", async () => {
			const topic = uniqueTopic();
			await broadcastGroupOfAnotherInstance(topic);
			await using user = await sweepAs(DENIED);

			const refusal = await rejectionOf(user.by.observePositions(topic));
			const later = await user.by.observePositions(topic);

			expect({ refusal, later: later.positions }).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				later: [],
			});
		});

		it("still takes the topic's sweep lock", async () => {
			const topic = uniqueTopic();
			await broadcastGroupOfAnotherInstance(topic);
			await using user = await sweepAs(DENIED);
			await rejectionOf(user.by.observePositions(topic));

			await sweepOf(topic, { by: user.by });

			expect(await control.exists(sweepLockKey(topic))).toBe(1);
		});
	});

	describe("when its user may not destroy a broadcast group", () => {
		it("refuses the delete for permission once, then leaves the group alone", async () => {
			const topic = uniqueTopic();
			const group = await broadcastGroupOfAnotherInstance(topic);
			await using user = await sweepAs([
				"~*",
				"&*",
				"+@all",
				"-xgroup|destroy",
			]);
			const position = {
				subscription: charge(topic),
				instanceId: ANOTHER_INSTANCE_ID,
			};

			const refusal = await rejectionOf(
				user.by.deleteInstancePosition(position),
			);
			const later = await user.by.deleteInstancePosition(position).then(
				() => "skipped",
				(error: unknown) => error,
			);

			expect({ refusal, later, groups: await groupNames(topic) }).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				later: "skipped",
				groups: [group],
			});
		});
	});

	async function broadcastGroupOfAnotherInstance(
		topic: Topic,
	): Promise<string> {
		await stored(topic);
		const group = instancePositionGroup({
			subscription: charge(topic),
			instanceId: ANOTHER_INSTANCE_ID,
		});
		await control.xGroupCreate(topicStreamKey(topic), group, "0");
		return group;
	}

	async function groupNames(topic: Topic): Promise<string[]> {
		const groups = await control.xInfoGroups(topicStreamKey(topic));
		return groups.map(({ name }) => String(name));
	}

	describe("backlog", () => {
		it("reads what each competing subscription has yet to receive as its lag, and what its parking holds", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 2, acknowledged: 1 });
			await parked(charge(topic), [1_000, 2_000]);

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([
				{ subscription: charge(topic), lag: 3, parked: 2 },
			]);
		});

		it("reads no backlog for a topic with no stream", async () => {
			expect(await retention.backlog(uniqueTopic())).toEqual([]);
		});

		it("leaves out the group of each broadcast instance", async () => {
			const topic = uniqueTopic();
			await broadcastGroupOfAnotherInstance(topic);

			expect(await retention.backlog(topic)).toEqual([]);
		});

		it("shows no lag for a subscription whose lag the server cannot count", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 1, acknowledged: 0 });
			await control.xDel(topicStreamKey(topic), ids[3] ?? "");

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([{ subscription: charge(topic), parked: 0 }]);
		});
	});

	describe("when the server fails the sweep for another reason", () => {
		it("rejects with the server's error as it is", async () => {
			const topic = uniqueTopic();
			await control.set(topicStreamKey(topic), "not a stream");

			expect(await rejectionOf(sweepOf(topic))).toEqual(
				expect.objectContaining({
					constructor: SimpleError,
					message: expect.stringMatching(/^WRONGTYPE /),
				}),
			);
		});
		it("leaves the topic's sweep lock to another instance", async () => {
			const topic = uniqueTopic();
			await control.set(topicStreamKey(topic), "not a stream");

			await rejectionOf(sweepOf(topic));

			expect(await control.exists(sweepLockKey(topic))).toBe(0);
		});

		it("keeps the lock another instance took once its own expired", async () => {
			const topic = uniqueTopic();
			await control.set(topicStreamKey(topic), "not a stream");
			const sweep = new RedisRetentionSweep(
				beforeFirst(control, "sMembers", () =>
					control.set(sweepLockKey(topic), "another"),
				),
				new RedisTransactions(transaction),
				INSTANCE_ID,
			);

			await rejectionOf(sweepOf(topic, { by: sweep }));

			expect(await control.get(sweepLockKey(topic))).toBe("another");
		});
	});

	it("holds the topic's sweep lock under the instance's id until its next sweep may be due", async () => {
		const topic = uniqueTopic();
		await stored(topic);

		await sweepOf(topic);
		const lock = sweepLockKey(topic);

		const nextSweepDueMs = SHORTEST_SWEEP_SHARE * PERIOD_MS;
		expect(await control.get(lock)).toBe(INSTANCE_ID);
		expect(await control.pTTL(lock)).toBeWithin(
			nextSweepDueMs / 2,
			nextSweepDueMs + 1,
		);
	});

	describe("when another instance holds the topic's sweep lock", () => {
		it("removes and counts nothing", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await control.set(sweepLockKey(topic), "another", {
				expiration: { type: "PX", value: PERIOD_MS },
			});

			const counted = await reported(topic);

			expect({
				remaining: await remaining(topic),
				counted,
				totals: await totalsOf(topic, "charge"),
			}).toEqual({ remaining: ids, counted: [], totals: undefined });
		});
	});

	describe("when its period has passed before it starts", () => {
		it("removes nothing", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			const ended = new AbortController();
			ended.abort();

			await sweepOf(topic, { signal: ended.signal });

			expect(await remaining(topic)).toEqual(ids);
		});
	});

	describe("when an entry the subscription has yet to read was deleted outside flume", () => {
		it("counts a gap of unknown size for the subscription along with what the sweep removed", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await control.xDel(topicStreamKey(topic), ids[3]);

			await sweepOf(topic);

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				neverDelivered: exact(3),
				unknown: 1,
			});
		});

		it("counts no gap of unknown size for a subscription that read past the deleted entry", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 5, acknowledged: 5 });
			await control.xDel(topicStreamKey(topic), ids[3]);

			await sweepOf(topic);

			expect(await totalsOf(topic, "charge")).toBeUndefined();
		});

		it("counts that gap once over the chunks of a sweep", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic, NODE_AND_A_HALF_MS);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await control.xDel(topicStreamKey(topic), ids[50]);

			await sweepOf(topic, { cutoffMs: 141 });

			expect((await totalsOf(topic, "charge"))?.unknown).toBe(1);
		});

		it("counts that gap at the first sweep that sees it, before any sweep removes the deleted entry's place", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic, NODE_AND_A_HALF_MS);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await control.xDel(topicStreamKey(topic), ids[145]);

			await sweepOf(topic, { cutoffMs: 141 });

			expect((await totalsOf(topic, "charge"))?.unknown).toBe(1);
		});

		it("counts the gap of two deletions a sweep passes only the first of, though the subscription then reads past both", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic, NODE_AND_A_HALF_MS);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await control.xDel(topicStreamKey(topic), ids[20]);
			await control.xDel(topicStreamKey(topic), ids[145]);
			await sweepOf(topic, { cutoffMs: 141 });
			await read(topic, "charge", { read: 150, acknowledged: 150 });
			await periodPassed(topic);

			await sweepOf(topic, { periodMs: SHORT_PERIOD_MS });

			expect((await totalsOf(topic, "charge"))?.unknown).toBe(1);
		});

		it("counts no gap of unknown size for a subscription whose position reads no lag though nothing was deleted", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await control.xGroupCreate(
				topicStreamKey(topic),
				groupName(billingSubscription(topic, "charge")),
				ids[1],
			);

			await sweepOf(topic);

			expect((await totalsOf(topic, "charge"))?.unknown).toBe(0);
		});

		it("counts that gap once over sweeps", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await control.xDel(topicStreamKey(topic), ids[1]);
			await sweepOf(topic, { cutoffMs: 3_000 });
			await periodPassed(topic);

			await sweepOf(topic, { periodMs: SHORT_PERIOD_MS });

			expect((await totalsOf(topic, "charge"))?.unknown).toBe(1);
		});
	});

	describe("when a retire deletes the topic stream after a chunk finds it present", () => {
		it.each(["xInfoStream", "xInfoGroups"])(
			"ends the sweep without a failure when the stream goes before %s",
			async (command) => {
				const topic = uniqueTopic();
				await stored(topic);
				await group(topic, "charge", { read: 0, acknowledged: 0 });
				const retired = new RedisRetentionSweep(
					control,
					new RedisTransactions(
						deletingBefore(transaction, command, topicStreamKey(topic)),
					),
					INSTANCE_ID,
				);

				const ended = await sweepOf(topic, { by: retired }).then(
					() => "ended",
					(failure) => failure,
				);

				expect({ ended, charge: await totalsOf(topic, "charge") }).toEqual({
					ended: "ended",
					charge: undefined,
				});
			},
		);
	});

	describe("when a retire deletes the topic stream while a chunk's transaction waits", () => {
		it("ends the sweep without a failure and counts nothing", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });

			await whileChunkHeld(
				1,
				() => control.del(topicStreamKey(topic)),
				() => sweepOf(topic, { by: held }),
			);

			expect(await totalsOf(topic, "charge")).toBeUndefined();
		});
	});

	describe("when its period passes while a chunk runs", () => {
		it("finishes that chunk and starts no other", async () => {
			const topic = uniqueTopic();
			const ids = await stored(topic, NODE_AND_A_HALF_MS);
			const ended = new AbortController();

			await whileChunkHeld(
				1,
				async () => ended.abort(),
				() => sweepOf(topic, { by: held, cutoffMs: 121, signal: ended.signal }),
			);

			expect(await remaining(topic)).toEqual(ids.slice(100));
		});
	});

	describe("when another instance destroys a group between a chunk's read of the groups and its transaction", () => {
		it("counts nothing for the destroyed group and keeps the count of the other", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await group(topic, "charge", { read: 0, acknowledged: 0 });
			await group(topic, "audit", { read: 0, acknowledged: 0 });

			await whileChunkHeld(
				SECOND_CHUNK,
				() => control.xGroupDestroy(topicStreamKey(topic), "billing:audit"),
				() => sweepOf(topic, { by: held }),
			);

			expect({
				charge: await totalsOf(topic, "charge"),
				audit: await totalsOf(topic, "audit"),
				remaining: (await remaining(topic)).length,
			}).toEqual({
				charge: { ...NOTHING, neverDelivered: exact(3) },
				audit: undefined,
				remaining: 2,
			});
		});
	});

	describe("when a subscription loses messages or its parking outside flume", () => {
		it("adds a gap of unknown size to the subscription's totals for each loss of its messages", async () => {
			const topic = uniqueTopic();

			await retention.lost(charge(topic), "messages");
			await retention.lost(charge(topic), "messages");

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				unknown: 2,
			});
		});

		it("adds an unknown count to the subscription's expired parked messages for each loss of its parking", async () => {
			const topic = uniqueTopic();

			await retention.lost(charge(topic), "parking");

			expect(await expiredOf(topic, "charge")).toEqual({
				expired: 0,
				unknown: 1,
			});
		});
	});

	describe("when an instance destroys its broadcast group while another observes the topic", () => {
		it("observes the positions whose groups remain", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const stream = topicStreamKey(topic);
			const [stopping, staying] = ["00000000000000aa", "00000000000000bb"].map(
				(instanceId) =>
					instancePositionGroup({ subscription: charge(topic), instanceId }),
			);
			for (const group of [stopping, staying])
				await control.xGroupCreate(stream, group, "0");
			const observing = new RedisRetentionSweep(
				beforeFirst(control, "xInfoConsumers", () =>
					control.xGroupDestroy(stream, stopping),
				),
				new RedisTransactions(transaction),
				INSTANCE_ID,
			);

			const { positions } = await observing.observePositions(topic);

			expect(positions.map(({ instanceId }) => instanceId)).toEqual([
				"00000000000000bb",
			]);
		});
	});

	describe("when a retire deletes the topic stream while it observes the topic", () => {
		it("observes no position", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const stream = topicStreamKey(topic);
			await control.xGroupCreate(
				stream,
				instancePositionGroup({
					subscription: charge(topic),
					instanceId: ANOTHER_INSTANCE_ID,
				}),
				"0",
			);
			const observing = new RedisRetentionSweep(
				deletingBefore(control, "xInfoConsumers", stream),
				new RedisTransactions(transaction),
				INSTANCE_ID,
			);

			const { positions } = await observing.observePositions(topic);

			expect(positions).toEqual([]);
		});
	});

	describe("when its connection reconnects", () => {
		let observing: RedisRetentionSweep;

		beforeEach(() => {
			observing = new RedisRetentionSweep(
				proxied,
				new RedisTransactions(transaction),
				INSTANCE_ID,
			);
		});

		afterEach(async () => {
			proxy.acceptNew();
			await pollUntil(
				"the connection is ready",
				() => proxied.isReady,
				10_000,
				systemClock,
			);
		});

		async function disconnected(): Promise<void> {
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the connection is down",
				() => !proxied.isReady,
				10_000,
				systemClock,
			);
		}

		it("names a different connection in an observation after the reconnect", async () => {
			const topic = uniqueTopic();
			const before = await observing.observePositions(topic);
			await disconnected();
			proxy.acceptNew();
			await pollUntil(
				"the connection is ready",
				() => proxied.isReady,
				10_000,
				systemClock,
			);

			const after = await observing.observePositions(topic);

			expect(after.connection).not.toBe(before.connection);
		});

		it("refuses an observation while its connection is down, so no observation reads across a reconnect", async () => {
			const topic = uniqueTopic();
			await disconnected();

			const refusal = await rejectionOf(observing.observePositions(topic));

			expect(refusal).toBeInstanceOf(ClientClosedError);
		});
	});
});
