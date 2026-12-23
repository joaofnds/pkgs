import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	EventId,
	Flume,
	PermanentFailure,
	PublishRefusedError,
	Retention,
	RetentionStrategy,
	RetryPolicy,
	SweepRefusedError,
	SystemClock,
	SystemRandom,
	Topic,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	createFlumeInstance,
	FakeClock,
	FakeProbe,
	MIN_LEASE_MS,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { createClient, SimpleError } from "redis";
import { AcknowledgedTrim } from "../../src/acknowledged-trim";
import { redisBroker } from "../../src/index";
import { sweepIntentKey, topicStreamKey } from "../../src/redis-keys";
import { RedisRetentionSweep } from "../../src/redis-retention-sweep";
import { RedisTransactions } from "../../src/redis-transactions";
import { rejectionOf } from "../../src/test-support/rejection-of";
import { brokerUrl } from "../broker-url";
import { ServerFaults } from "../server-faults";
import { claimAndRunReplied } from "../support/claim-and-run-replied";
import { OpenedConnections } from "../support/opened-connections";
import { refusedForMemory } from "../support/refused-for-memory";

const systemClock = new SystemClock();
const random = new SystemRandom();
const DAY_MS = 24 * 60 * 60 * 1000;
const LONG_AGO_MS = 1_000;

describe("RedisBroker over maxmemory", () => {
	let inspector: ReturnType<typeof createClient>;
	let faults: ServerFaults;
	let flumes: Flume[] = [];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
		faults = new ServerFaults(inspector, systemClock);
	});

	afterAll(() => inspector.destroy());

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		flumes = [];
	});

	function instance(): Flume {
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl() }),
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		return flume;
	}

	async function stored(topic: string): Promise<[string, unknown][]> {
		const keys = (await inspector.keys(`flume:{${topic}}:*`)).sort();
		return Promise.all(
			keys.map(async (key): Promise<[string, unknown]> => [
				key,
				await contents(key),
			]),
		);
	}

	async function contents(key: string): Promise<unknown> {
		const type = await inspector.type(key);
		if (type === "string") return inspector.get(key);
		if (type === "set") return (await inspector.sMembers(key)).sort();
		if (type === "stream")
			return (await inspector.xInfoGroups(key)).map(({ name }) => name).sort();
		return type;
	}

	async function declaredEarlier(
		topic: string,
		subscriptions: readonly string[],
	): Promise<void> {
		const deploy = instance();
		deploy.topic(topic);
		for (const name of subscriptions)
			deploy.on(topic, name, new RecordingHandler());

		await deploy.declare();
	}

	async function parkedOrder(topic: string): Promise<void> {
		const probe = new FakeProbe();
		const worker = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl() }),
			probe,
		});
		worker.topic(topic);
		worker.on(topic, "charge", {
			handle: async () => {
				throw new PermanentFailure("the order cannot be charged");
			},
		});
		await worker.start();
		try {
			await worker.emit(topic, "order-1");
			await pollUntil(
				"the order is parked",
				() => probe.parkedCalls.length === 1,
				5_000,
				systemClock,
			);
		} finally {
			await worker.stop();
		}
	}

	async function storedLongAgo(stream: string): Promise<void> {
		for (let order = 1; order <= 3; order += 1)
			await inspector.xAdd(stream, `${order}-0`, { envelope: `${order}` });
	}

	/** A sweep on connections of its own, whose cutoff falls after every message `storedLongAgo` stores. */
	async function retentionSweep() {
		const connections = new OpenedConnections();
		const retention = new RedisRetentionSweep(
			await connections.open("sweep-over-maxmemory"),
			new RedisTransactions(
				await connections.open("sweep-over-maxmemory-transaction"),
			),
			"sweep-over-maxmemory",
		);

		return {
			sweep: (topic: Topic, strategy: RetentionStrategy) =>
				retention.sweep({
					topic,
					strategy,
					cutoffMs: LONG_AGO_MS,
					periodMs: 60_000,
					signal: new AbortController().signal,
					counted: () => {},
					parkings: [],
					expired: () => {},
				}),
			gaps: (topic: Topic) => retention.gaps(topic),
			[Symbol.asyncDispose]: () => connections.close(),
		};
	}

	/** Order 1 of an untilAcknowledged topic stays pending until `decline` fails it past its one attempt, after every later order was acknowledged. */
	async function firstOrderHeldWhileLaterOnesAreAcknowledged() {
		const topic = new Topic(`orders.${random.id()}`);
		const stream = topicStreamKey(topic);
		const probe = new FakeProbe();
		const worker = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl() }),
			probe,
		});
		flumes.push(worker);
		const declining = Promise.withResolvers<void>();
		worker.topic(topic.name, {
			retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
		});
		worker.on(
			topic.name,
			"charge",
			{
				handle: async (event) => {
					if (event.payload !== 1) return;
					await declining.promise;
					throw new Error("charge declined");
				},
			},
			{ leaseMs: MIN_LEASE_MS, retry: new RetryPolicy({ maxAttempts: 1 }) },
		);
		await worker.start();
		for (let order = 1; order <= 3; order += 1)
			await worker.emit(topic.name, order);
		await pollUntil(
			"every order but the first is acknowledged",
			async () =>
				(await inspector.xPending(stream, "billing:charge")).pending === 1 &&
				(await inspector.xInfoGroups(stream))[0]?.lag === 0,
			5_000,
			systemClock,
		);

		return {
			topic,
			stream,
			probe,
			pendingId: String(
				(await inspector.xPending(stream, "billing:charge")).firstId,
			),
			decline: () => declining.resolve(),
		};
	}

	/** Has the server refuse the park of the held order for memory, then frees the memory and waits until the order is parked. */
	async function parkedOnceMemoryFalls(orders: {
		readonly probe: FakeProbe;
		readonly decline: () => void;
	}): Promise<void> {
		{
			await using _ = await faults.overMaxmemory();
			orders.decline();
			await pollUntil(
				"the park is refused",
				() => orders.probe.parkFailedCalls.length > 0,
				5_000,
				systemClock,
			);
		}
		await pollUntil(
			"the order is parked",
			() => orders.probe.parkedCalls.length > 0,
			MIN_LEASE_MS + 5_000,
			systemClock,
		);
	}

	async function entryIds(stream: string): Promise<string[]> {
		const entries = await inspector.xRange(stream, "-", "+");
		return (entries ?? []).flatMap((entry) =>
			entry === null ? [] : [entry.id],
		);
	}

	function refusal(call: Promise<unknown>): Promise<unknown> {
		return call.then(
			() => "resolved",
			(error: unknown) =>
				error instanceof TopologyWriteRefusedError ? error.reason : error,
		);
	}

	it("starts over the topic and subscription a deploy step declared and handles what the topic holds", async () => {
		const topic = `orders.${random.id()}`;
		const deploy = instance();
		deploy.topic(topic);
		deploy.on(topic, "charge", new RecordingHandler());
		await deploy.declare();
		const producer = instance();
		await producer.start();
		await producer.emit(topic, 1);
		await using _ = await faults.overMaxmemory();
		const handler = new RecordingHandler();
		const app = instance();
		app.topic(topic);
		app.on(topic, "charge", handler);

		await app.start();

		await pollUntil(
			"the subscription handles the event",
			() => handler.events.length > 0,
			5_000,
			systemClock,
		);
		expect({
			states: app.status().subscriptions.map(({ state }) => state.status),
			handled: handler.events.map((event) => event.payload),
		}).toEqual({ states: ["running"], handled: [1] });
	});

	it("starts with a broadcast subscription whose position the server refuses still starting, runs the others, and creates the position once memory falls", async () => {
		const topic = `orders.${random.id()}`;
		const deploy = instance();
		deploy.topic(topic);
		deploy.on(topic, "charge", new RecordingHandler());
		deploy.on(topic, "refresh-cache", new RecordingHandler(), {
			delivery: DeliveryMode.Broadcast,
		});
		await deploy.declare();
		await using memory = await faults.overMaxmemory();
		const app = instance();
		app.topic(topic);
		const charge = app.on(topic, "charge", new RecordingHandler());
		const refreshed = new RecordingHandler();
		const refresh = app.on(topic, "refresh-cache", refreshed, {
			delivery: DeliveryMode.Broadcast,
		});

		await app.start();
		await pollUntil(
			"the other subscription runs",
			() => charge.state.status === "running",
			5_000,
			systemClock,
		);
		const whileRefused = refresh.state;
		await memory.end();
		await pollUntil(
			"the broadcast subscription runs",
			() => refresh.state.status === "running",
			10_000,
			systemClock,
		);
		await pollUntil(
			"an emit is stored once the memory guard reads memory fallen",
			() => app.emit(topic, 1).then(() => true, refusedForMemory),
			5_000,
			systemClock,
		);
		await pollUntil(
			"the broadcast subscription handles the event",
			() => refreshed.events.length > 0,
			5_000,
			systemClock,
		);

		expect({
			whileRefused,
			handled: refreshed.events.map((event) => event.payload),
		}).toEqual({
			whileRefused: { status: "starting" },
			handled: [1],
		});
	});

	describe("when the server answers OOM to an emit before the memory guard reads again", () => {
		it.each([
			["a plain emit", false],
			["a deduplicated emit", true],
		])("refuses %s with reason memory", async (_, deduplication) => {
			const topic = `orders.${random.id()}`;
			await declaredEarlier(topic, []);
			const broker = redisBroker({ url: brokerUrl(), deduplication })(
				createFlumeInstance({ clock: new FakeClock(), random }),
			);
			await broker.connect(new AbortController().signal);
			await using _broker = {
				[Symbol.asyncDispose]: () => broker.close(new AbortController().signal),
			};
			await using _memory = await faults.overMaxmemory();

			const refused = await rejectionOf(
				broker.publish(
					new Topic(topic),
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);

			expect(refused).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "memory",
				}),
			);
		});
	});

	it("refuses a first declaration with reason memory and writes nothing", async () => {
		const topic = `orders.${random.id()}`;
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic);
		deploy.on(topic, "charge", new RecordingHandler());

		const refused = await refusal(deploy.declare());

		expect({ refused, stored: await stored(topic) }).toEqual({
			refused: "memory",
			stored: [],
		});
	});

	it("keeps the server's out-of-memory error as the refusal's cause", async () => {
		const topic = `orders.${random.id()}`;
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic);

		expect(await rejectionOf(deploy.declare())).toEqual(
			expect.objectContaining({
				constructor: TopologyWriteRefusedError,
				reason: "memory",
				cause: expect.objectContaining({
					message: expect.stringMatching(/^OOM /),
				}),
			}),
		);
	});

	it("refuses a first declaration of a topic stream created elsewhere with reason memory and leaves the stream as it was", async () => {
		const topic = `orders.${random.id()}`;
		await inspector.xAdd(`flume:{${topic}}:stream`, "0-1", {
			flume: "declared",
		});
		const before = await stored(topic);
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic);

		const refused = await refusal(deploy.declare());

		expect({ refused, stored: await stored(topic) }).toEqual({
			refused: "memory",
			stored: before,
		});
	});

	it("refuses a first declaration of a subscription on a declared topic with reason memory and leaves what the topic holds", async () => {
		const topic = `orders.${random.id()}`;
		await declaredEarlier(topic, ["charge"]);
		const before = await stored(topic);
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic);
		deploy.on(topic, "charge", new RecordingHandler());
		deploy.on(topic, "refund", new RecordingHandler());

		const refused = await refusal(deploy.declare());

		expect({ refused, stored: await stored(topic) }).toEqual({
			refused: "memory",
			stored: before,
		});
	});

	it("refuses a first declaration of a retained subscription with reason memory and leaves what the topic holds", async () => {
		const topic = `orders.${random.id()}`;
		const retention = Retention.window({ maxAgeMs: DAY_MS });
		const owner = instance();
		owner.topic(topic, { retention });
		await owner.declare();
		const before = await stored(topic);
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic, { retention });
		deploy.on(topic, "archive", new RecordingHandler(), { from: "retained" });

		const refused = await refusal(deploy.declare());

		expect({ refused, stored: await stored(topic) }).toEqual({
			refused: "memory",
			stored: before,
		});
	});

	it("refuses a reconcile with reason memory and leaves what the topic holds", async () => {
		const topic = `orders.${random.id()}`;
		await declaredEarlier(topic, ["charge"]);
		const before = await stored(topic);
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic, {
			retention: Retention.untilAcknowledged({ maxAgeMs: DAY_MS }),
		});
		deploy.on(topic, "charge", new RecordingHandler());

		const refused = await refusal(deploy.declare({ reconcile: true }));

		expect({ refused, stored: await stored(topic) }).toEqual({
			refused: "memory",
			stored: before,
		});
	});

	it("refuses a redrive with reason memory and leaves the message parked", async () => {
		const topic = `orders.${random.id()}`;
		await parkedOrder(topic);
		await using _ = await faults.overMaxmemory();
		const operator = instance();
		operator.topic(topic);
		operator.on(topic, "charge", new RecordingHandler());
		await operator.start();

		const refused = await refusal(
			operator.redrive(topic, "charge", { limit: 10 }),
		);

		expect({
			refused,
			parked: (await operator.parked(topic, "charge", { limit: 10 })).length,
		}).toEqual({ refused: "memory", parked: 1 });
	});

	it("refuses a retire with reason memory and leaves what the topic holds", async () => {
		const topic = `orders.${random.id()}`;
		await declaredEarlier(topic, ["charge", "old-charge"]);
		const before = await stored(topic);
		await using _ = await faults.overMaxmemory();
		const deploy = instance();
		deploy.topic(topic);

		const refused = await refusal(
			deploy.retire([{ topic, subscription: "old-charge" }]),
		);

		expect({ refused, stored: await stored(topic) }).toEqual({
			refused: "memory",
			stored: before,
		});
	});

	it("runs an acknowledged trim whose key the server refuses, so it frees memory, reports nothing, and schedules no retry", async () => {
		const topic = new Topic(`orders.${random.id()}`);
		const stream = topicStreamKey(topic);
		await inspector.xAdd(stream, "*", { envelope: "1" });
		await using connections = new OpenedConnections();
		const control = await connections.open("acktrim-over-maxmemory");
		const failures: unknown[] = [];
		const clock = new FakeClock();
		const trim = new AcknowledgedTrim({
			control,
			topic,
			stream,
			withoutGroups: "everything",
			instance: createFlumeInstance({ clock, random }),
			failed: (cause) => failures.push(cause),
		});
		await using _memory = await faults.overMaxmemory();

		trim.acknowledged();
		await claimAndRunReplied(control);
		const runsAhead = clock.pendingTimers;
		await trim.stop();

		expect({
			length: await inspector.xLen(stream),
			failures,
			runsAhead,
		}).toEqual({ length: 0, failures: [], runsAhead: 0 });
	});

	it("frees in its sweep what every subscription of a topic acknowledged, ahead of the steps the server refuses", async () => {
		const topic = new Topic(`orders.${random.id()}`);
		const stream = topicStreamKey(topic);
		for (let order = 1; order <= 3; order += 1)
			await inspector.xAdd(stream, "*", { envelope: `${order}` });
		await inspector.xGroupCreate(stream, "billing:charge", "$");
		await inspector.xAdd(sweepIntentKey(topic), "1-0", {
			trimmed: "topic",
		});
		await using retention = await retentionSweep();

		await using _ = await faults.overMaxmemory();
		await rejectionOf(retention.sweep(topic, "untilAcknowledged"));

		expect(await inspector.xLen(stream)).toBe(0);
	});

	it("keeps a delivery past its attempts pending while the server refuses its park, and parks it as delivery-limit once memory falls", async () => {
		const orders = await firstOrderHeldWhileLaterOnesAreAcknowledged();

		await parkedOnceMemoryFalls(orders);

		const { parkFailedCalls, parkedCalls } = orders.probe;
		const refusals = parkFailedCalls.length;
		expect({
			refused: parkFailedCalls.map(({ msg, error }) => [
				msg.deliveryCount,
				error,
			]),
			parked: parkedCalls.map(({ cause, msg }) => [cause, msg.deliveryCount]),
		}).toEqual({
			refused: Array.from({ length: refusals }, (_, i) => [
				i + 1,
				expect.objectContaining({ message: expect.stringMatching(/^OOM /) }),
			]),
			parked: [["delivery-limit", refusals + 1]],
		});
	});

	it("frees nothing at or after a delivery past its attempts while the server refuses its park", async () => {
		const orders = await firstOrderHeldWhileLaterOnesAreAcknowledged();
		await using retention = await retentionSweep();
		await using _ = await faults.overMaxmemory();
		orders.decline();
		await pollUntil(
			"the park is refused",
			() => orders.probe.parkFailedCalls.length > 0,
			5_000,
			systemClock,
		);

		await retention.sweep(orders.topic, "untilAcknowledged");

		const kept = await entryIds(orders.stream);
		expect({ first: kept[0], stored: kept.length }).toEqual({
			first: orders.pendingId,
			stored: 3,
		});
	});

	it("frees a delivery whose park the server refused once it is parked", async () => {
		const orders = await firstOrderHeldWhileLaterOnesAreAcknowledged();
		await using retention = await retentionSweep();
		await parkedOnceMemoryFalls(orders);

		await retention.sweep(orders.topic, "untilAcknowledged");

		expect(await inspector.xLen(orders.stream)).toBe(0);
	});

	it("refuses the age trim of a window topic for memory, keeping the server's error, and removes and counts nothing", async () => {
		const topic = new Topic(`orders.${random.id()}`);
		const stream = topicStreamKey(topic);
		await storedLongAgo(stream);
		await inspector.xGroupCreate(stream, "billing:charge", "0");
		await using retention = await retentionSweep();

		await using _ = await faults.overMaxmemory();
		const refusal = await retention.sweep(topic, "window").then(
			() => "swept",
			(error: unknown) => error,
		);

		expect({
			refusal,
			stored: await inspector.xLen(stream),
			gaps: await retention.gaps(topic),
			intents: await inspector.xLen(sweepIntentKey(topic)),
		}).toEqual({
			refusal: expect.objectContaining({
				constructor: SweepRefusedError,
				reason: "memory",
				cause: expect.objectContaining({
					constructor: SimpleError,
					message: expect.stringMatching(/^OOM /),
				}),
			}),
			stored: 3,
			gaps: [],
			intents: 0,
		});
	});

	it("trims and counts a window topic it was refused for memory once memory falls", async () => {
		const topic = new Topic(`orders.${random.id()}`);
		const stream = topicStreamKey(topic);
		await storedLongAgo(stream);
		await inspector.xGroupCreate(stream, "billing:charge", "0");
		await using retention = await retentionSweep();
		await using memory = await faults.overMaxmemory();
		await rejectionOf(retention.sweep(topic, "window"));

		await memory.end();
		await retention.sweep(topic, "window");

		expect({
			stored: await inspector.xLen(stream),
			neverDelivered: (await retention.gaps(topic))[0]?.totals.neverDelivered,
		}).toEqual({ stored: 0, neverDelivered: { count: 3, bound: "exact" } });
	});
});
