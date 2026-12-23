import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	Clock,
	GapCount,
	GapTotals,
	ParkedExpiry,
	ParkingSweep,
	SubscriptionAddress,
	SweepRefusedError,
	SweptGap,
	SystemClock,
	SystemRandom,
	Topic,
	TopicSweep,
} from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import {
	AckPolicy,
	DeliverPolicy,
	JetStreamClient,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	MsgRequest,
	NextMsgRequest,
	PurgeOpts,
} from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	nanos,
	PermissionViolationError,
	RequestError,
} from "@nats-io/transport-node";
import { ConsumerListIncompleteError } from "../src/consumer-list-incomplete-error";
import { GapRecordInvalidError } from "../src/gap-record-invalid-error";
import { LossRecordContendedError } from "../src/loss-record-contended-error";
import {
	consumerName,
	gapRecordSubject,
	instancePositionName,
	lossRecordSubject,
	parkingStreamName,
	parkingSubject,
	parkingSubjects,
	TOPOLOGY_STREAM,
	topicStreamName,
	topicSubject,
} from "../src/nats-names";
import {
	LOSS_RETRY_DELAY_MS,
	NatsRetentionSweep,
} from "../src/nats-retention-sweep";
import {
	JetStreamSession,
	NatsTopologyStore,
} from "../src/nats-topology-store";
import { replyOf } from "../src/test-support/paged-consumer-list";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { storedAtMs } from "./support/stored-at-ms";

const systemClock = new SystemClock();
const random = new SystemRandom();
const STORED = 5;
const KEPT_FROM = 4;
const PERIOD_MS = 60_000;
const SHORT_PERIOD_MS = 200;
/** The 80% of a short period in which a finished sweep ends the next one. */
const RECENT_FINISH_MS = 0.8 * SHORT_PERIOD_MS;
/** The two short periods in which a sweep that wrote an intent may still run. */
const LIVE_INTENT_MS = 2 * SHORT_PERIOD_MS;
/** How long the server's clock may take to pass a time these tests wait on. */
const SERVER_CLOCK_WAIT_MS = 10_000;
const PUBLISH_BATCH = 1_000;
const MAX_AGE_MS = 1_000;
const NO_LOSS = { neverDelivered: 0, removedWhilePending: 0, unknown: 0 };
const NOTHING: GapTotals = {
	neverDelivered: { count: 0, bound: "exact" },
	removedWhilePending: { count: 0, bound: "exact" },
	unknown: 0,
};

/** The stream get answers `next_by_subj`, though @nats-io/jetstream types its query as `seq` or `last_by_subj`. */
function nextOn(subject: string, seq: number): MsgRequest {
	const query: NextMsgRequest = { seq, next_by_subj: subject };
	return query as unknown as MsgRequest;
}

function atMost(count: number): GapCount {
	return { count, bound: "atMost" };
}

/** Lets the first `allowed` writes through, and refuses every later one as a sweep that lost its connection would. */
function writesRefusedAfter(
	client: JetStreamClient,
	allowed: number,
): JetStreamClient {
	let writes = 0;
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return (...args: Parameters<JetStreamClient["publish"]>) => {
					writes += 1;
					return writes <= allowed
						? target.publish(...args)
						: Promise.reject(new Error("the sweep lost its connection"));
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Lets another instance write `record` to `subject` just before the first write through this client. */
function writtenFirstByAnother(
	client: JetStreamClient,
	subject: string,
	record: object,
): JetStreamClient {
	let writes = 0;
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return async (...args: Parameters<JetStreamClient["publish"]>) => {
					writes += 1;
					if (writes === 1)
						await target.publish(subject, JSON.stringify(record));
					return target.publish(...args);
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

/** Lets another instance write `subject` just before every write through this client, so each write finds the record changed. */
function alwaysWrittenFirstByAnother(
	client: JetStreamClient,
	subject: string,
): JetStreamClient {
	return new Proxy(client, {
		get(target, property) {
			if (property === "publish")
				return async (...args: Parameters<JetStreamClient["publish"]>) => {
					await target.publish(subject, JSON.stringify({}));
					return target.publish(...args);
				};
			const value = Reflect.get(target, property, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

function purgeRefused(
	manager: JetStreamManager,
	failure = new Error("the sweep stopped"),
): JetStreamManager {
	return purgedBy(manager, () => Promise.reject(failure));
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
	readonly parkings?: readonly ParkingSweep[];
	readonly expired?: (expiry: ParkedExpiry) => void;
}

describe(NatsRetentionSweep, () => {
	let connection: NatsConnection;
	let manager: JetStreamManager;
	let client: JetStreamClient;
	let topology: NatsTopologyStore;
	let retention: NatsRetentionSweep;

	beforeAll(async () => {
		connection = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(connection);
		client = jetstream(connection);
		const session: JetStreamSession = {
			connection,
			manager,
			client,
			state: { connected: true },
		};
		topology = new NatsTopologyStore({
			session: () => session,
			replicas: 1,
			instance: { id: "0123456789abcdef", clock: systemClock, random },
		});
		// Reading server time creates the topology stream the sweeps write their records to.
		await topology.serverTime();
		retention = retentionOver(session);
	});

	afterAll(() => connection.close());

	function retentionOver(
		session: JetStreamSession,
		clock: Clock = systemClock,
	): NatsRetentionSweep {
		return new NatsRetentionSweep(() => session, { clock, random });
	}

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
			const { seq } = await client.publish(topicSubject(topic), `${message}`);
			await serverPast(await storedAt(topic, seq));
		}
		return storedAt(topic, KEPT_FROM);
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
		return (await storedAt(topic, count)) + 1;
	}

	function recordingPurges(purges: (PurgeOpts | undefined)[]) {
		return retentionOver({
			connection,
			manager: purgesRecorded(manager, purges),
			client,
			state: { connected: true },
		});
	}

	function storedAt(topic: Topic, seq: number): Promise<number> {
		return storedAtMs(manager, topicStreamName(topic), seq);
	}

	async function consumer(
		topic: Topic,
		name: string,
		progress: { read: number; acknowledged: readonly number[] },
	): Promise<void> {
		const durable = consumerName(
			new SubscriptionAddress({ topic, namespace: "billing", name }),
		);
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
			parkings = [],
			expired = () => {},
		}: SweepOptions = {},
	) {
		const sweep: TopicSweep = {
			topic,
			strategy: "window",
			cutoffMs,
			periodMs,
			signal,
			counted,
			parkings,
			expired,
		};
		return by.sweep(sweep);
	}

	/** Sweeps under the short period once 80% of it has passed since the last write of the topic's record, so the sweep before it ends no later one. */
	async function sweepAgain(
		topic: Topic,
		cutoffMs: number,
		options: SweepOptions = {},
	): Promise<void> {
		await recordOlderThan(topic, RECENT_FINISH_MS);
		await sweepOf(topic, cutoffMs, { ...options, periodMs: SHORT_PERIOD_MS });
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

	/** Counts the reads of the topic's streams by the requests a listener on their API subjects receives, direct gets apart from the stream gets only the leader answers. */
	async function readsOf(topic: Topic) {
		const listener = await connect({ servers: brokerUrl() });
		const streams = [topicStreamName(topic), parkingStreamName(topic)];
		const direct = streams.flatMap((stream) => [
			listener.subscribe(`$JS.API.DIRECT.GET.${stream}`),
			listener.subscribe(`$JS.API.DIRECT.GET.${stream}.>`),
		]);
		const [topicLeader, parkingLeader] = streams.map((stream) =>
			listener.subscribe(`$JS.API.STREAM.MSG.GET.${stream}`),
		);
		await listener.flush();
		return {
			async counted() {
				await listener.flush();
				return {
					direct: direct.reduce((sum, sub) => sum + sub.getReceived(), 0),
					topicLeader: (topicLeader?.getReceived() ?? 0) > 0,
					parkingLeader: (parkingLeader?.getReceived() ?? 0) > 0,
				};
			},
			[Symbol.asyncDispose]: () => listener.close(),
		};
	}

	/** Counts the listings of the topic stream's consumers by the requests a listener on their API subject receives. */
	async function consumerListingsOf(topic: Topic) {
		const listener = await connect({ servers: brokerUrl() });
		const listings = listener.subscribe(
			`$JS.API.CONSUMER.LIST.${topicStreamName(topic)}`,
		);
		await listener.flush();
		return {
			async counted() {
				await listener.flush();
				return listings.getReceived();
			},
			[Symbol.asyncDispose]: () => listener.close(),
		};
	}

	function charge(topic: Topic): SubscriptionAddress {
		return new SubscriptionAddress({
			topic,
			namespace: "billing",
			name: "charge",
		});
	}

	function audit(topic: Topic): SubscriptionAddress {
		return new SubscriptionAddress({
			topic,
			namespace: "billing",
			name: "audit",
		});
	}

	/** Parks each message on the parking of `subscription` in a millisecond of its own and returns their sequences. */
	async function parked(
		subscription: SubscriptionAddress,
		count = STORED,
	): Promise<number[]> {
		await manager.streams.add({
			name: parkingStreamName(subscription.topic),
			subjects: [parkingSubjects(subscription.topic)],
		});
		const sequences: number[] = [];
		for (let message = 1; message <= count; message += 1) {
			const { seq } = await client.publish(
				parkingSubject(subscription),
				`${message}`,
			);
			sequences.push(seq);
			await serverPast(await parkedAtMs(subscription.topic, seq));
		}
		return sequences;
	}

	async function parkedAtMs(topic: Topic, seq: number): Promise<number> {
		const message = await manager.streams.getMessage(parkingStreamName(topic), {
			seq,
		});
		if (message === null) throw new Error(`nothing parked at ${seq}`);
		return message.time.getTime();
	}

	async function stillParked(
		subscription: SubscriptionAddress,
	): Promise<number[]> {
		const sequences: number[] = [];
		for (let from = 1; ;) {
			const message = await manager.streams.getMessage(
				parkingStreamName(subscription.topic),
				nextOn(parkingSubject(subscription), from),
			);
			if (message === null) return sequences;
			sequences.push(message.seq);
			from = message.seq + 1;
		}
	}

	async function expiredOf(topic: Topic, name: string) {
		const gaps = await retention.gaps(topic);
		return gaps.find(({ subscription }) => subscription.name === name)?.parked;
	}

	/** Writes the topic's record and returns once server time has passed the write, so a sweep under a period of zero finds the sweep that wrote its intent dead. */
	async function recorded(topic: Topic, record: unknown): Promise<void> {
		await client.publish(gapRecordSubject(topic), JSON.stringify(record));
		await recordOlderThan(topic, 0);
	}

	/** Returns once server time is more than `ms` past the last write of the topic's record, as a sweep that reads the record measures it. */
	async function recordOlderThan(topic: Topic, ms: number): Promise<void> {
		const written = await manager.streams.getMessage(TOPOLOGY_STREAM, {
			last_by_subj: gapRecordSubject(topic),
		});
		if (!written) throw new Error("the topic has no record");
		await serverPast(written.time.getTime() + ms);
	}

	/** Returns once the server's clock, which stamps stored messages and sweeps read, has passed `ms`. */
	async function serverPast(ms: number): Promise<void> {
		await pollUntil(
			`server time passes ${ms}`,
			async () => (await serverTime()) > ms,
			SERVER_CLOCK_WAIT_MS,
			systemClock,
		);
	}

	async function serverTime(): Promise<number> {
		const { ts } = await manager.streams.info(TOPOLOGY_STREAM);
		if (ts === undefined) throw new Error("the server sent no time");
		return Date.parse(ts);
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

	describe("when its signal aborts between two steps of a purge", () => {
		it("sends no further step, and a later sweep finishes the purge and counts it", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await backlog(topic, 25_000);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const period = new AbortController();
			const purges: (PurgeOpts | undefined)[] = [];
			const cutShort = retentionOver({
				connection,
				manager: purgedBy(manager, (stream, options) => {
					purges.push(options);
					period.abort();
					return manager.streams.purge(stream, options);
				}),
				client,
				state: { connected: true },
			});
			await sweepOf(topic, cutoffMs, { by: cutShort, signal: period.signal });
			const countedByThen = await totalsOf(topic, "charge");
			await recordOlderThan(topic, LIVE_INTENT_MS);

			await sweepOf(topic, cutoffMs, { periodMs: SHORT_PERIOD_MS });

			expect({
				purges,
				countedByThen,
				counted: await totalsOf(topic, "charge"),
				remaining: await remaining(topic),
			}).toEqual({
				purges: [{ seq: 10_001 }],
				countedByThen: undefined,
				counted: { ...NOTHING, neverDelivered: atMost(25_000) },
				remaining: [],
			});
		});
	});

	describe("when the server lists only part of the topic's consumers", () => {
		it("fails, removing and counting nothing", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const partial = retentionOver({
				connection: {
					request: async () =>
						replyOf({ total: 1, missing: ["billing__charge"] }),
				},
				manager,
				client,
				state: { connected: true },
			});

			const failure = await rejectionOf(
				sweepOf(topic, cutoffMs, { by: partial }),
			);

			expect({
				failure,
				remaining: await remaining(topic),
				gaps: await retention.gaps(topic),
			}).toEqual({
				failure: expect.any(ConsumerListIncompleteError),
				remaining: [1, 2, 3, 4, 5],
				gaps: [],
			});
		});
	});

	it("counts every subscription of a topic with more consumers than the server lists at once", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		const names = Array.from({ length: 300 }, (_, index) => `charge-${index}`);
		await Promise.all(
			names.map((name) => consumer(topic, name, { read: 0, acknowledged: [] })),
		);

		await sweepOf(topic, cutoffMs);

		const gaps = await retention.gaps(topic);
		expect(gaps.map(({ subscription }) => subscription.name).sort()).toEqual(
			names.sort(),
		);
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

	it("adds what each broadcast instance had yet to receive to its subscription's totals, with no entry of the instance's own", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		for (const instanceId of ["00000000000000aa", "00000000000000bb"])
			await manager.consumers.add(topicStreamName(topic), {
				durable_name: instancePositionName({
					subscription: charge(topic),
					instanceId,
				}),
				ack_policy: AckPolicy.Explicit,
				deliver_policy: DeliverPolicy.All,
			});

		await sweepOf(topic, cutoffMs);

		const record = await manager.streams.getMessage(TOPOLOGY_STREAM, {
			last_by_subj: gapRecordSubject(topic),
		});
		expect({
			recorded: Object.keys(record?.json<{ totals: object }>().totals ?? {}),
			charge: await totalsOf(topic, "charge"),
		}).toEqual({
			recorded: [consumerName(charge(topic))],
			charge: { ...NOTHING, neverDelivered: atMost(6) },
		});
	});

	it("adds each sweep's counts to the totals", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 4, acknowledged: [1] });
		await consumer(topic, "audit", { read: 0, acknowledged: [] });
		await sweepOf(topic, cutoffMs);

		await sweepAgain(topic, await storedAt(topic, STORED));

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

	/** A sweep that writes its intent, then loses its connection before it writes its counts. */
	function disconnectedAfterIntent(): NatsRetentionSweep {
		return disconnectedAfterWrites(1);
	}

	function disconnectedAfterWrites(allowed: number): NatsRetentionSweep {
		const session: JetStreamSession = {
			connection,
			manager,
			client: writesRefusedAfter(client, allowed),
			state: { connected: true },
		};
		return retentionOver(session);
	}

	it("reports nothing when the write of its counts fails", async () => {
		const topic = uniqueTopic();
		const cutoffMs = await stored(topic);
		await consumer(topic, "charge", { read: 0, acknowledged: [] });
		const counted: SweptGap[] = [];

		const failure = await rejectionOf(
			sweepOf(topic, cutoffMs, {
				by: disconnectedAfterIntent(),
				counted: (gap) => counted.push(gap),
			}),
		);

		expect({ failure, remaining: await remaining(topic), counted }).toEqual({
			failure: new Error("the sweep lost its connection"),
			remaining: [4, 5],
			counted: [],
		});
	});

	it("reports no expired parked messages when the write of their count fails", async () => {
		const topic = uniqueTopic();
		await stored(topic);
		const sequences = await parked(charge(topic));
		const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
		const expired: ParkedExpiry[] = [];

		const failure = await rejectionOf(
			sweepOf(topic, 0, {
				by: disconnectedAfterIntent(),
				parkings: [{ subscription: charge(topic), cutoffMs }],
				expired: (expiry) => expired.push(expiry),
			}),
		);

		expect({
			failure,
			parked: await stillParked(charge(topic)),
			expired,
		}).toEqual({
			failure: new Error("the sweep lost its connection"),
			parked: sequences.slice(3),
			expired: [],
		});
	});

	it("sweeps a topic with no stream without failing", async () => {
		const topic = uniqueTopic();

		await sweepOf(topic, Date.now());

		expect(await retention.gaps(topic)).toEqual([]);
	});

	describe("backlog", () => {
		/** Declares the subscription's entry, as its namespace's start does, and creates its competing consumer. */
		async function subscribed(
			subscription: SubscriptionAddress,
			progress: { read: number; acknowledged: readonly number[] },
		): Promise<void> {
			await topology.createEntry(
				{ kind: "subscription", subscription },
				new TextEncoder().encode("declared"),
			);
			await consumer(subscription.topic, subscription.name, progress);
		}

		it("reads what each competing subscription has yet to receive as its lag, and what its parking holds", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await subscribed(charge(topic), { read: 2, acknowledged: [1] });
			await parked(charge(topic), 2);

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([
				{ subscription: charge(topic), lag: 3, parked: 2 },
			]);
		});

		it("reads each subscription's lag and parked messages apart from another's on the topic", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await subscribed(charge(topic), { read: 2, acknowledged: [1] });
			await subscribed(audit(topic), { read: 0, acknowledged: [] });
			await parked(charge(topic), 2);
			await parked(audit(topic), 1);

			const backlog = await retention.backlog(topic);

			expect(
				[...backlog].sort((a, b) =>
					a.subscription.name.localeCompare(b.subscription.name),
				),
			).toEqual([
				{ subscription: audit(topic), lag: 5, parked: 1 },
				{ subscription: charge(topic), lag: 3, parked: 2 },
			]);
		});

		it("reads no parked messages for a subscription with no parking", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await subscribed(charge(topic), { read: 0, acknowledged: [] });

			const backlog = await retention.backlog(topic);

			expect(backlog).toEqual([
				{ subscription: charge(topic), lag: 5, parked: 0 },
			]);
		});

		it("reads no backlog for a topic with no stream", async () => {
			expect(await retention.backlog(uniqueTopic())).toEqual([]);
		});

		it("leaves out the consumer of each broadcast instance", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await topology.createEntry(
				{ kind: "subscription", subscription: charge(topic) },
				new TextEncoder().encode("declared"),
			);
			await manager.consumers.add(topicStreamName(topic), {
				durable_name: instancePositionName({
					subscription: charge(topic),
					instanceId: "00000000000000aa",
				}),
				ack_policy: AckPolicy.Explicit,
				deliver_policy: DeliverPolicy.All,
			});

			expect(await retention.backlog(topic)).toEqual([]);
		});

		it("reads the backlog without listing the topic's consumers, which only the instance that sweeps the topic does", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await subscribed(charge(topic), { read: 0, acknowledged: [] });
			await using listings = await consumerListingsOf(topic);

			await retention.backlog(topic);

			expect(await listings.counted()).toBe(0);
		});
	});

	describe("when a server limit set outside flume removed messages the subscription had yet to receive", () => {
		async function limitedTo(topic: Topic, messages: number): Promise<void> {
			await manager.streams.update(topicStreamName(topic), {
				subjects: [topicSubject(topic)],
				max_msgs: messages,
			});
		}

		it("counts a gap of unknown size for the subscription along with what the sweep removed", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 1, acknowledged: [1] });
			await limitedTo(topic, 3);

			await sweepOf(topic, cutoffMs);

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				neverDelivered: atMost(1),
				unknown: 1,
			});
		});

		it("reports the gap of unknown size it counts", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 1, acknowledged: [1] });
			await limitedTo(topic, 3);

			const counted = await reported(topic, cutoffMs);

			expect(counted).toContainEqual({
				subscription: charge(topic),
				cause: "unknown",
				count: 1,
				bound: "unknown",
			});
		});

		/** Lets a MaxAge remove every stored message, lifts it, and stores one more message, so nothing lies before a cutoff at that message. */
		async function agedOut(topic: Topic): Promise<number> {
			const stream = topicStreamName(topic);
			const config = { subjects: [topicSubject(topic)] };
			await manager.streams.update(stream, {
				...config,
				max_age: nanos(MAX_AGE_MS),
				duplicate_window: nanos(MAX_AGE_MS),
			});
			await pollUntil(
				"the MaxAge removes every stored message",
				async () => (await remaining(topic)).length === 0,
				10 * MAX_AGE_MS,
				systemClock,
			);
			await manager.streams.update(stream, { ...config, max_age: 0 });
			await client.publish(topicSubject(topic), `${STORED + 1}`);
			return storedAt(topic, STORED + 1);
		}

		it("counts a gap of unknown size for a subscription a MaxAge left behind, though nothing lies before the cutoff", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const cutoffMs = await agedOut(topic);

			await sweepOf(topic, cutoffMs);

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				unknown: 1,
			});
		});

		it("purges nothing for a consumer flume did not create", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await manager.consumers.add(topicStreamName(topic), {
				durable_name: "inspector",
				ack_policy: AckPolicy.Explicit,
			});
			const cutoffMs = await agedOut(topic);
			const purges: (PurgeOpts | undefined)[] = [];

			await sweepOf(topic, cutoffMs, { by: recordingPurges(purges) });

			expect(purges).toEqual([]);
		});

		it("counts the gap of unknown size once over the sweeps after it", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const cutoffMs = await agedOut(topic);

			await sweepOf(topic, cutoffMs, { periodMs: 0 });
			await sweepOf(topic, cutoffMs, { periodMs: 0 });

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				unknown: 1,
			});
		});

		it("counts no gap of unknown size for a subscription that had received every removed message", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 2, acknowledged: [1, 2] });
			await limitedTo(topic, 3);

			await sweepOf(topic, cutoffMs);

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				neverDelivered: atMost(1),
			});
		});
	});

	describe("when an earlier sweep died between recording its intent and its purge", () => {
		const died = () =>
			retentionOver({
				connection,
				manager: purgeRefused(manager),
				client,
				state: { connected: true },
			});

		it("completes that sweep's purge and count once twice the period has passed", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			await rejectionOf(sweepOf(topic, cutoffMs, { by: died() }));
			await recordOlderThan(topic, LIVE_INTENT_MS);
			const purges: (PurgeOpts | undefined)[] = [];

			await sweepOf(topic, await storedAt(topic, STORED), {
				periodMs: SHORT_PERIOD_MS,
				by: recordingPurges(purges),
			});

			expect({
				remaining: await remaining(topic),
				purges,
				gaps: await retention.gaps(topic),
			}).toEqual({
				remaining: [5],
				purges: [{ seq: 4 }, { seq: 5 }],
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
			await rejectionOf(sweepOf(topic, cutoffMs, { by: died() }));
			await recordOlderThan(topic, LIVE_INTENT_MS);

			const counted = await reported(topic, await storedAt(topic, STORED), {
				periodMs: SHORT_PERIOD_MS,
			});

			expect(counted).toEqual([
				{ subscription: charge(topic), cause: "never-delivered", ...atMost(3) },
				{ subscription: charge(topic), cause: "never-delivered", ...atMost(1) },
			]);
		});

		it("reports none of that sweep's counts when the write that completes them fails", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			await rejectionOf(sweepOf(topic, cutoffMs, { by: died() }));
			await recordOlderThan(topic, LIVE_INTENT_MS);
			const counted: SweptGap[] = [];

			const failure = await rejectionOf(
				sweepOf(topic, cutoffMs, {
					periodMs: SHORT_PERIOD_MS,
					by: disconnectedAfterWrites(0),
					counted: (gap) => counted.push(gap),
				}),
			);

			expect({ failure, remaining: await remaining(topic), counted }).toEqual({
				failure: new Error("the sweep lost its connection"),
				remaining: [4, 5],
				counted: [],
			});
		});

		it("completes that sweep's purge in steps of at most 10,000 messages", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await backlog(topic, 25_000);
			await rejectionOf(sweepOf(topic, cutoffMs, { by: died() }));
			await recordOlderThan(topic, LIVE_INTENT_MS);
			await client.publish(topicSubject(topic), "25001");
			const purges: (PurgeOpts | undefined)[] = [];

			await sweepOf(topic, (await storedAt(topic, 25_001)) + 1, {
				periodMs: SHORT_PERIOD_MS,
				by: recordingPurges(purges),
			});

			expect({ remaining: await remaining(topic), purges }).toEqual({
				remaining: [],
				purges: [
					{ seq: 10_001 },
					{ seq: 20_001 },
					{ seq: 25_001 },
					{ seq: 25_002 },
				],
			});
		});

		it("removes nothing while that sweep may still run", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await rejectionOf(sweepOf(topic, cutoffMs, { by: died() }));

			await sweepOf(topic, cutoffMs, { periodMs: PERIOD_MS });

			expect(await remaining(topic)).toEqual([1, 2, 3, 4, 5]);
		});
	});

	describe("when the topic's record names a purge past what the sweep would remove", () => {
		it("removes nothing the sweep's own cutoffs keep, from the topic or a parking", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			const sequences = await parked(charge(topic));
			const parkingCutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			await recorded(topic, {
				totals: {},
				intent: {
					purgeBelow: Number.MAX_SAFE_INTEGER,
					counts: {},
					parkings: { [consumerName(charge(topic))]: Number.MAX_SAFE_INTEGER },
				},
			});

			await sweepOf(topic, cutoffMs, {
				periodMs: 0,
				parkings: [{ subscription: charge(topic), cutoffMs: parkingCutoffMs }],
			});

			expect({
				remaining: await remaining(topic),
				parked: await stillParked(charge(topic)),
			}).toEqual({ remaining: [4, 5], parked: sequences.slice(3) });
		});

		it.each([
			[
				"intent",
				{ totals: {}, intent: { purgeBelow: "everything", counts: {} } },
			],
			["last sweep time", { totals: {}, sweptAtMs: "yesterday" }],
		])(
			"rejects a record whose %s it cannot read, and removes nothing",
			async (_, record) => {
				const topic = uniqueTopic();
				const cutoffMs = await stored(topic);
				await recorded(topic, record);

				const failure = await sweepOf(topic, cutoffMs, { periodMs: 0 }).then(
					() => "swept",
					(error: unknown) => error,
				);

				expect({
					failure,
					remaining: await remaining(topic),
				}).toEqual({
					failure: new GapRecordInvalidError(gapRecordSubject(topic)),
					remaining: [1, 2, 3, 4, 5],
				});
			},
		);
	});

	describe("when a newer version wrote fields this one does not know to the topic's record", () => {
		/** A record of a newer version, its subscription's totals and expiries included. */
		function newerRecord(topic: Topic) {
			const charged = consumerName(charge(topic));
			return {
				totals: { [charged]: { ...NO_LOSS, neverDelivered: 1, skipped: 2 } },
				parked: { [charged]: { expired: 4, unknown: 0, archived: 3 } },
				compactedAtMs: 7,
			};
		}

		async function recordOf(topic: Topic): Promise<unknown> {
			const message = await manager.streams.getMessage(TOPOLOGY_STREAM, {
				last_by_subj: gapRecordSubject(topic),
			});
			return message?.json();
		}

		it("keeps them while it adds what it removed", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const sequences = await parked(charge(topic));
			const parkingCutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			const newer = newerRecord(topic);
			await recorded(topic, newer);

			await sweepOf(topic, cutoffMs, {
				periodMs: 0,
				parkings: [{ subscription: charge(topic), cutoffMs: parkingCutoffMs }],
			});

			const charged = consumerName(charge(topic));
			expect(await recordOf(topic)).toEqual({
				...newer,
				totals: { [charged]: { ...NO_LOSS, neverDelivered: 4, skipped: 2 } },
				parked: { [charged]: { expired: 7, unknown: 0, archived: 3 } },
			});
		});

		it("keeps them when it finds nothing to remove", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const newer = newerRecord(topic);
			await recorded(topic, newer);

			await sweepOf(topic, 0, { periodMs: 0 });

			expect(await recordOf(topic)).toEqual(newer);
		});

		it("keeps them while it completes a dead sweep", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const newer = newerRecord(topic);
			await recorded(topic, {
				...newer,
				intent: { purgeBelow: 1, counts: {}, parkings: {} },
			});

			await sweepOf(topic, 0, { periodMs: 0 });

			expect(await recordOf(topic)).toEqual(newer);
		});
	});

	describe("when a sweep of the topic found nothing to remove less than 80% of a period ago", () => {
		it("lists none of the topic's consumers, which that sweep did for every instance", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			await sweepOf(topic, 0);
			const requests: string[] = [];
			const recording = retentionOver({
				connection: {
					request: (subject, payload, options) => {
						requests.push(subject);
						return connection.request(subject, payload, options);
					},
				},
				manager,
				client,
				state: { connected: true },
			});

			await sweepOf(topic, 0, { by: recording });

			expect(requests).toEqual([]);
		});
	});

	describe("when a sweep of the topic finished less than 80% of a period ago", () => {
		it("removes nothing", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await sweepOf(topic, await storedAt(topic, 2));

			await sweepOf(topic, cutoffMs, { periodMs: PERIOD_MS });

			expect(await remaining(topic)).toEqual([2, 3, 4, 5]);
		});

		it("removes what the topic stored before the cutoff once 80% of the period has passed", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await sweepOf(topic, await storedAt(topic, 2));

			await sweepAgain(topic, cutoffMs);

			expect(await remaining(topic)).toEqual([4, 5]);
		});
	});

	describe("when a subscription's parking holds messages past its parking age", () => {
		it("purges each parked message stored before the parking's cutoff", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const sequences = await parked(charge(topic));
			const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);

			await sweepOf(topic, 0, {
				parkings: [{ subscription: charge(topic), cutoffMs }],
			});

			expect(await stillParked(charge(topic))).toEqual(sequences.slice(3));
		});

		it("adds what it purged to the subscription's expired parked messages and reports it once the write lands", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const sequences = await parked(charge(topic));
			const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			const expired: ParkedExpiry[] = [];

			await sweepOf(topic, 0, {
				parkings: [{ subscription: charge(topic), cutoffMs }],
				expired: (expiry) => expired.push(expiry),
			});

			expect({ gaps: await retention.gaps(topic), expired }).toEqual({
				gaps: [
					{
						subscription: charge(topic),
						totals: NOTHING,
						parked: { expired: 3, unknown: 0 },
					},
				],
				expired: [{ subscription: charge(topic), count: 3, bound: "exact" }],
			});
		});

		it("purges each subscription's parking at its own cutoff", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const charged = await parked(charge(topic));
			const audited = await parked(audit(topic));

			await sweepOf(topic, 0, {
				parkings: [
					{
						subscription: charge(topic),
						cutoffMs: await parkedAtMs(topic, charged[1] ?? 0),
					},
					{
						subscription: audit(topic),
						cutoffMs: await parkedAtMs(topic, audited[4] ?? 0),
					},
				],
			});

			expect({
				charge: await stillParked(charge(topic)),
				audit: await stillParked(audit(topic)),
				gaps: {
					charge: await expiredOf(topic, "charge"),
					audit: await expiredOf(topic, "audit"),
				},
			}).toEqual({
				charge: charged.slice(1),
				audit: audited.slice(4),
				gaps: {
					charge: { expired: 1, unknown: 0 },
					audit: { expired: 4, unknown: 0 },
				},
			});
		});

		describe("when the topic's stream was deleted outside flume", () => {
			it("purges each parked message stored before the parking's cutoff and counts it expired", async () => {
				const topic = uniqueTopic();
				await stored(topic);
				const sequences = await parked(charge(topic));
				const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
				await manager.streams.delete(topicStreamName(topic));

				await sweepOf(topic, 0, {
					parkings: [{ subscription: charge(topic), cutoffMs }],
				});

				expect({
					parked: await stillParked(charge(topic)),
					expired: await expiredOf(topic, "charge"),
				}).toEqual({
					parked: sequences.slice(3),
					expired: { expired: 3, unknown: 0 },
				});
			});
		});

		it("keeps the gap totals and the expired parked messages of every sweep", async () => {
			const topic = uniqueTopic();
			const topicCutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const sequences = await parked(charge(topic));
			await sweepOf(topic, 0, {
				parkings: [
					{
						subscription: charge(topic),
						cutoffMs: await parkedAtMs(topic, sequences[1] ?? 0),
					},
				],
			});

			await sweepAgain(topic, topicCutoffMs, {
				parkings: [
					{
						subscription: charge(topic),
						cutoffMs: await parkedAtMs(topic, sequences[3] ?? 0),
					},
				],
			});
			await sweepAgain(topic, topicCutoffMs);

			expect(await retention.gaps(topic)).toEqual([
				{
					subscription: charge(topic),
					totals: { ...NOTHING, neverDelivered: atMost(3) },
					parked: { expired: 3, unknown: 0 },
				},
			]);
		});

		it("purges no parking of a subscription that parked nothing before its cutoff", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const sequences = await parked(charge(topic));
			const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			const purges: (PurgeOpts | undefined)[] = [];

			await sweepOf(topic, 0, {
				by: recordingPurges(purges),
				parkings: [
					{ subscription: charge(topic), cutoffMs },
					{ subscription: audit(topic), cutoffMs },
				],
			});

			expect(purges.flatMap((purge) => purge?.filter ?? [])).toEqual([
				parkingSubject(charge(topic)),
			]);
		});

		it("sweeps a subscription with no parking without failing", async () => {
			const topic = uniqueTopic();
			await stored(topic);

			await sweepOf(topic, 0, {
				parkings: [{ subscription: charge(topic), cutoffMs: Date.now() }],
			});

			expect(await retention.gaps(topic)).toEqual([]);
		});

		it("removes nothing from the parking when its period has passed before it starts", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const sequences = await parked(charge(topic));
			const ended = new AbortController();
			ended.abort();

			await sweepOf(topic, 0, {
				signal: ended.signal,
				parkings: [{ subscription: charge(topic), cutoffMs: Date.now() }],
			});

			expect(await stillParked(charge(topic))).toEqual(sequences);
		});
	});

	describe("when an earlier sweep died between recording a parking purge and its count", () => {
		it("completes that purge and records an unknown number of expired parked messages once twice the period has passed", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const sequences = await parked(charge(topic));
			const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			const died = retentionOver({
				connection,
				manager: purgeRefused(manager),
				client,
				state: { connected: true },
			});
			await rejectionOf(
				sweepOf(topic, 0, {
					by: died,
					parkings: [{ subscription: charge(topic), cutoffMs }],
				}),
			);
			await recordOlderThan(topic, LIVE_INTENT_MS);
			const expired: ParkedExpiry[] = [];

			await sweepOf(topic, 0, {
				periodMs: SHORT_PERIOD_MS,
				parkings: [{ subscription: charge(topic), cutoffMs }],
				expired: (expiry) => expired.push(expiry),
			});

			expect({
				parked: await stillParked(charge(topic)),
				gaps: await retention.gaps(topic),
				expired,
			}).toEqual({
				parked: sequences.slice(3),
				gaps: [
					{
						subscription: charge(topic),
						totals: NOTHING,
						parked: { expired: 0, unknown: 1 },
					},
				],
				expired: [{ subscription: charge(topic), count: 1, bound: "unknown" }],
			});
		});

		it("reports no expired parked messages when the write that completes that purge fails", async () => {
			const topic = uniqueTopic();
			await stored(topic);
			const sequences = await parked(charge(topic));
			const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			const parkings = [{ subscription: charge(topic), cutoffMs }];
			const died = retentionOver({
				connection,
				manager: purgeRefused(manager),
				client,
				state: { connected: true },
			});
			await rejectionOf(sweepOf(topic, 0, { by: died, parkings }));
			await recordOlderThan(topic, LIVE_INTENT_MS);
			const expired: ParkedExpiry[] = [];

			const failure = await rejectionOf(
				sweepOf(topic, 0, {
					periodMs: SHORT_PERIOD_MS,
					by: disconnectedAfterWrites(0),
					parkings,
					expired: (expiry) => expired.push(expiry),
				}),
			);

			expect({
				failure,
				parked: await stillParked(charge(topic)),
				expired,
			}).toEqual({
				failure: new Error("the sweep lost its connection"),
				parked: sequences.slice(3),
				expired: [],
			});
		});

		describe("and the topic's stream was then deleted outside flume", () => {
			it("completes that parking purge all the same", async () => {
				const topic = uniqueTopic();
				await stored(topic);
				const sequences = await parked(charge(topic));
				const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
				const died = retentionOver({
					connection,
					manager: purgeRefused(manager),
					client,
					state: { connected: true },
				});
				await rejectionOf(
					sweepOf(topic, 0, {
						by: died,
						parkings: [{ subscription: charge(topic), cutoffMs }],
					}),
				);
				await manager.streams.delete(topicStreamName(topic));
				await recordOlderThan(topic, LIVE_INTENT_MS);

				const outcome = await sweepOf(topic, 0, {
					periodMs: SHORT_PERIOD_MS,
					parkings: [{ subscription: charge(topic), cutoffMs }],
				}).then(
					() => "swept",
					(error: unknown) => error,
				);

				expect({
					outcome,
					parked: await stillParked(charge(topic)),
					expired: await expiredOf(topic, "charge"),
				}).toEqual({
					outcome: "swept",
					parked: sequences.slice(3),
					expired: { expired: 0, unknown: 1 },
				});
			});
		});
	});

	describe("when another sweep writes the topic's record first", () => {
		it("ends without failing and removes nothing", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			const raced = retentionOver({
				connection,
				manager,
				client: writtenFirstByAnother(client, gapRecordSubject(topic), {
					totals: {},
				}),
				state: { connected: true },
			});

			await sweepOf(topic, cutoffMs, { by: raced });

			expect(await remaining(topic)).toEqual([1, 2, 3, 4, 5]);
		});
	});

	describe("when its purge fails for another reason", () => {
		it("rejects with the failure as it is", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			const stop = new Error("the sweep stopped");
			const stopped = retentionOver({
				connection,
				manager: purgeRefused(manager, stop),
				client,
				state: { connected: true },
			});

			const failure = await rejectionOf(
				sweepOf(topic, cutoffMs, { by: stopped }),
			);

			expect(failure).toBe(stop);
		});
	});

	describe("when its user may not purge the topic", () => {
		let refusedConnection: NatsConnection;
		let refused: NatsRetentionSweep;

		beforeAll(async () => {
			refusedConnection = await connect({
				servers: brokerUrl(),
				user: "nopurge",
				pass: "nopurge",
			});
			const session: JetStreamSession = {
				connection: refusedConnection,
				manager: await jetstreamManager(refusedConnection),
				client: jetstream(refusedConnection),
				state: { connected: true },
			};
			refused = retentionOver(session);
		});

		afterAll(() => refusedConnection.close());

		it("refuses the sweep for permission, keeping the server's error, and removes and counts nothing", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });

			const refusal = await sweepOf(topic, cutoffMs, { by: refused }).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				refusal,
				remaining: await remaining(topic),
				gaps: await retention.gaps(topic),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
					cause: expect.objectContaining({
						constructor: RequestError,
						cause: expect.any(PermissionViolationError),
					}),
				}),
				remaining: [1, 2, 3, 4, 5],
				gaps: [],
			});
		});

		it("leaves the topic to a sweep that may purge it in the same period", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			await rejectionOf(sweepOf(topic, cutoffMs, { by: refused }));

			await sweepOf(topic, cutoffMs);

			expect({
				remaining: await remaining(topic),
				totals: await totalsOf(topic, "charge"),
			}).toEqual({
				remaining: [4, 5],
				totals: { ...NOTHING, neverDelivered: atMost(3) },
			});
		});
	});

	describe("when its user may purge every stream but one", () => {
		let refusedConnection: NatsConnection;
		let refused: NatsRetentionSweep;

		beforeAll(async () => {
			refusedConnection = await connect({
				servers: brokerUrl(),
				user: "nopurgeone",
				pass: "nopurgeone",
			});
			const session: JetStreamSession = {
				connection: refusedConnection,
				manager: await jetstreamManager(refusedConnection),
				client: jetstream(refusedConnection),
				state: { connected: true },
			};
			refused = retentionOver(session);
		});

		afterAll(() => refusedConnection.close());

		it("expires the parked messages of a topic it may not purge all the same", async () => {
			const topic = new Topic("denied.expire");
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const sequences = await parked(charge(topic));
			const parkingCutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);

			const refusal = await sweepOf(topic, cutoffMs, {
				by: refused,
				parkings: [{ subscription: charge(topic), cutoffMs: parkingCutoffMs }],
			}).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				refusal,
				remaining: await remaining(topic),
				parked: await stillParked(charge(topic)),
				expired: await expiredOf(topic, "charge"),
				totals: await totalsOf(topic, "charge"),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: [1, 2, 3, 4, 5],
				parked: sequences.slice(3),
				expired: { expired: 3, unknown: 0 },
				totals: NOTHING,
			});
		});

		it("leaves the topic to an instance that may purge it in the same period", async () => {
			const topic = new Topic("denied.share");
			const cutoffMs = await stored(topic);
			const sequences = await parked(charge(topic));
			const parkingCutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			await rejectionOf(
				sweepOf(topic, cutoffMs, {
					by: refused,
					parkings: [
						{ subscription: charge(topic), cutoffMs: parkingCutoffMs },
					],
				}),
			);

			await sweepOf(topic, cutoffMs);

			expect(await remaining(topic)).toEqual([4, 5]);
		});

		it("keeps the last purge of the topic recent, so an instance that may purge it does not purge it twice in a period", async () => {
			const topic = new Topic("denied.recent");
			const cutoffMs = await stored(topic);
			const sequences = await parked(charge(topic));
			const parkingCutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			await sweepOf(topic, cutoffMs);
			await recordOlderThan(topic, 0);
			await rejectionOf(
				sweepOf(topic, cutoffMs, {
					by: refused,
					periodMs: 0,
					parkings: [
						{ subscription: charge(topic), cutoffMs: parkingCutoffMs },
					],
				}),
			);

			await sweepOf(topic, (await storedAt(topic, STORED)) + 1);

			expect(await remaining(topic)).toEqual([4, 5]);
		});

		it("skips the refused purge on its later sweeps and reports no refusal again", async () => {
			const topic = new Topic("denied.again");
			const cutoffMs = await stored(topic);
			await rejectionOf(sweepOf(topic, cutoffMs, { by: refused, periodMs: 0 }));

			const later = await sweepOf(topic, cutoffMs, {
				by: refused,
				periodMs: 0,
			}).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect(later).toBe("swept");
		});

		it("leaves a dead sweep's intent to an instance that may purge the topic", async () => {
			const topic = new Topic("denied.dead");
			const cutoffMs = await stored(topic);
			const intent = { purgeBelow: 4, counts: {} };
			await recorded(topic, { totals: {}, intent });

			await rejectionOf(sweepOf(topic, cutoffMs, { by: refused, periodMs: 0 }));

			const record = await manager.streams.getMessage(TOPOLOGY_STREAM, {
				last_by_subj: gapRecordSubject(topic),
			});
			expect({
				remaining: await remaining(topic),
				intent: record?.json<{ intent: unknown }>().intent,
			}).toEqual({ remaining: [1, 2, 3, 4, 5], intent });
		});

		it("purges a topic whose parking it may not purge all the same", async () => {
			const topic = new Topic("denied.parking");
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			const sequences = await parked(charge(topic));
			const parkingCutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);

			const refusal = await sweepOf(topic, cutoffMs, {
				by: refused,
				parkings: [{ subscription: charge(topic), cutoffMs: parkingCutoffMs }],
			}).then(
				() => "swept",
				(error: unknown) => error,
			);

			expect({
				refusal,
				remaining: await remaining(topic),
				parked: await stillParked(charge(topic)),
				totals: await totalsOf(topic, "charge"),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: SweepRefusedError,
					reason: "permission",
				}),
				remaining: [4, 5],
				parked: sequences,
				totals: { ...NOTHING, neverDelivered: atMost(3) },
			});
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

		it("counts every loss when several are recorded at once", async () => {
			const topic = uniqueTopic();

			await Promise.all(
				Array.from({ length: 5 }, () =>
					retention.lost(charge(topic), "messages"),
				),
			);

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				unknown: 5,
			});
		});

		it("keeps the losses beside the counts of a sweep", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await consumer(topic, "charge", { read: 0, acknowledged: [] });
			await sweepOf(topic, cutoffMs);

			await retention.lost(charge(topic), "messages");

			expect(await totalsOf(topic, "charge")).toEqual({
				...NOTHING,
				neverDelivered: atMost(3),
				unknown: 1,
			});
		});

		it("waits before it writes a loss again when another instance wrote the record first", async () => {
			const topic = uniqueTopic();
			const clock = new FakeClock();
			const beaten = retentionOver(
				{
					connection,
					manager,
					client: writtenFirstByAnother(client, lossRecordSubject(topic), {}),
					state: { connected: true },
				},
				clock,
			);

			const recorded = beaten.lost(charge(topic), "messages");
			await pollUntil(
				"the loss waits",
				() => clock.pendingTimers === 1,
				2_000,
				systemClock,
			);
			const beforeTheWait = await totalsOf(topic, "charge");
			clock.advance(2 * LOSS_RETRY_DELAY_MS);
			await recorded;

			expect({
				beforeTheWait,
				afterIt: await totalsOf(topic, "charge"),
			}).toEqual({
				beforeTheWait: undefined,
				afterIt: { ...NOTHING, unknown: 1 },
			});
		});

		it("gives up, counting nothing, when another instance writes the record first every time", async () => {
			const topic = uniqueTopic();
			const contended = retentionOver({
				connection,
				manager,
				client: alwaysWrittenFirstByAnother(client, lossRecordSubject(topic)),
				state: { connected: true },
			});

			const failure = await rejectionOf(
				contended.lost(charge(topic), "messages"),
			);

			expect({
				failure,
				totals: await totalsOf(topic, "charge"),
			}).toEqual({
				failure: new LossRecordContendedError(lossRecordSubject(topic)),
				totals: undefined,
			});
		});

		it("sweeps the topic as if no loss had been recorded", async () => {
			const topic = uniqueTopic();
			const cutoffMs = await stored(topic);
			await retention.lost(charge(topic), "messages");

			await sweepOf(topic, cutoffMs);

			expect(await remaining(topic)).toEqual([4, 5]);
		});
	});

	describe("when its streams allow direct reads", () => {
		it("finds each cutoff through the stream get the stream leader answers, so a lagging replica never answers it", async () => {
			const topic = uniqueTopic();
			const keptFromMs = await stored(topic);
			const sequences = await parked(charge(topic));
			const cutoffMs = await parkedAtMs(topic, sequences[3] ?? 0);
			for (const stream of [topicStreamName(topic), parkingStreamName(topic)])
				await manager.streams.update(stream, { allow_direct: true });
			await using reads = await readsOf(topic);

			await sweepOf(topic, keptFromMs, {
				parkings: [{ subscription: charge(topic), cutoffMs }],
			});

			expect(await reads.counted()).toEqual({
				direct: 0,
				topicLeader: true,
				parkingLeader: true,
			});
		});
	});
});
