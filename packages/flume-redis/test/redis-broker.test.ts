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
	Broker,
	BrokerClosedError,
	Bytes,
	Clock,
	CloseIncompleteError,
	DeadlineExceededError,
	DeliveredMessage,
	DeliveryMode,
	EventHandler,
	EventId,
	Flume,
	FlumeInstance,
	InvalidDeadLetterError,
	InvalidFlumeConfigurationError,
	MAX_PUBLISH_DEADLINE_MS,
	ParkedExpiry,
	ParkedOptions,
	ParkingPage,
	PermanentFailure,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	RedrivenEntries,
	RedriveRules,
	Retention,
	RetireOptions,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SubscriptionAddress,
	SweepRefusedError,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
	TopologyEntry,
	TopologyLostError,
	TopologyReadRefusedError,
} from "@joaofnds/flume";
import {
	consume,
	createFlumeInstance,
	DEFAULT_DEDUPLICATION_WINDOW_MS,
	DEFAULT_LEASE_MS,
	DEFAULT_PARKING_AGE_MS,
	Declarer,
	Envelope,
	FakeClock,
	FakeProbe,
	FakeRandom,
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	MIN_LEASE_MS,
	PUBLISH_WINDOW_MAX_COUNT,
	RecordingHandler,
	sweepPeriodMs,
	ThrowingProbe,
} from "@joaofnds/flume/testing";
import {
	FaultProxy,
	HeldHandler,
	holdRedisRepliesAfter,
	outcomeOf,
	pollUntil,
	tally,
} from "@joaofnds/flume-test-support";
import {
	ClientOfflineError,
	createClient,
	ErrorReply,
	RESP_TYPES,
	SimpleError,
} from "redis";
import { ACKNOWLEDGED_TRIM_PERIOD_MS } from "../src/acknowledged-trim";
import { ParkWaitExceededError, redisBroker } from "../src/index";
import { REDELIVERY_CHECK_PERIOD_MS } from "../src/redelivery-check";
import {
	READ_BLOCK_MS,
	READ_SOCKET_TIMEOUT_MS,
	RedisConnection,
} from "../src/redis-connection";
import {
	connectionName,
	deduplicationConnectionName,
	readingConnectionName,
} from "../src/redis-connection-names";
import {
	acknowledgedTrimKey,
	DEAD_LETTER_FIELD,
	ENVELOPE_FIELD,
	groupName,
	parkingStreamKey,
	publishMarkerKey,
	redriveStreamKey,
	topicEntryKey,
	topicStreamKey,
} from "../src/redis-keys";
import { RedisTopologyStore } from "../src/redis-topology-store";
import { RedisTransactions } from "../src/redis-transactions";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { rejectionOf } from "../src/test-support/rejection-of";
import { UnexpectedRedisTypeError } from "../src/unexpected-redis-type-error";
import { brokerUrl } from "./broker-url";
import { intercepting } from "./intercepting";
import { MonitoredCommand, monitored } from "./monitored-commands";
import { ServerFaults } from "./server-faults";
import { connectionIdsNamed } from "./support/connection-ids-named";
import { OpenedConnections } from "./support/opened-connections";

const unbounded = new AbortController().signal;
const HOUR_MS = 60 * 60 * 1000;
const OUTAGE_SECONDS = 60;

const systemClock = new SystemClock();
const random = new SystemRandom();

/** Publishes one event per value, in order, each with the producer billing. */
async function publishEach(
	broker: Pick<Broker, "publish">,
	topic: Topic,
	values: readonly string[],
	body: (index: number) => Uint8Array = () => new Uint8Array([1]),
): Promise<void> {
	for (const [index, value] of values.entries())
		await broker.publish(
			topic,
			body(index),
			new EventId({ producer: "billing", value }),
		);
}

/**
 * How much earlier than a full period two granted claims' MONITOR stamps may
 * sit. The server expires a key at whole milliseconds against a time it
 * reads for the command, which can precede the command's MONITOR stamp by
 * the work it ran before the command in the same pass of its event loop. A
 * claim granted early by a real defect, such as a shorter expiry, sits far
 * more than this below the period.
 */
const CLAIM_STAMP_SLACK_MS = 10;

/**
 * Each claim of the trim key a full trim followed on the same connection,
 * which is a claim the server granted.
 */
function claimsThatTrimmed(
	commands: readonly MonitoredCommand[],
	{ key, stream }: { readonly key: string; readonly stream: string },
): MonitoredCommand[] {
	const lastClaim = new Map<string, MonitoredCommand>();
	const granted: MonitoredCommand[] = [];
	for (const command of commands) {
		const [name, target] = command.args;
		if (name === "SET" && target === key)
			lastClaim.set(command.connection, command);
		const trims =
			name === "XTRIM" && target === stream && !command.args.includes("~");
		const claim = lastClaim.get(command.connection);
		if (!trims || claim === undefined) continue;

		granted.push(claim);
		lastClaim.delete(command.connection);
	}
	return granted;
}

function shortestGapMs(commands: readonly MonitoredCommand[]): number {
	const times = commands.map(({ atMs }) => atMs).sort((a, b) => a - b);
	return Math.min(...times.slice(1).map((atMs, i) => atMs - (times[i] ?? 0)));
}

function connectionsRunning(
	commands: readonly MonitoredCommand[],
	...prefix: string[]
): string[] {
	const running = commands.filter(({ args }) =>
		prefix.every((word, i) => args[i] === word),
	);
	return [...new Set(running.map(({ connection }) => connection))].sort();
}

interface StoredEntry {
	readonly declaredAt: number;
	readonly [field: string]: unknown;
}

function declaration(topic: Topic, slots?: number) {
	return {
		topics: [
			new TopicDeclaration({
				topic,
				owner: "billing",
				retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
			}),
		],
		subscriptions: [
			new Subscription({
				topic,
				namespace: "shipping",
				name: "label",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
				slots,
			}),
		],
	};
}

function replyCodesOf(failures: readonly unknown[]): string[] {
	const codes = failures.map((cause) =>
		cause instanceof ErrorReply ? cause.message.split(" ", 1)[0] : cause,
	);
	return [...new Set(codes)].map(String);
}

function uniqueTopic(): Topic {
	return new Topic(`orders.${random.id()}`);
}

function chargeOf(topic: Topic): SubscriptionAddress {
	return new SubscriptionAddress({
		topic,
		namespace: "billing",
		name: "charge",
	});
}

describe("RedisBroker", () => {
	let inspector: ReturnType<typeof createClient>;
	let faults: ServerFaults;
	let brokers: Broker[];
	let consumers: RunningConsumer[];
	let flumes: Flume[];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
		faults = new ServerFaults(inspector, systemClock);
	});

	afterAll(() => inspector.destroy());

	beforeEach(() => {
		brokers = [];
		consumers = [];
		flumes = [];
	});

	afterEach(async () => {
		await Promise.all(flumes.map((flume) => flume.stop()));
		await Promise.all(consumers.map((consumer) => consumer.stop()));
		await Promise.all(
			brokers.map((broker) => broker.close(new AbortController().signal)),
		);
	});

	function flumeInstance(clock: Clock = new SystemClock()): FlumeInstance {
		return createFlumeInstance({ clock, random });
	}

	async function connectedBroker(
		instance: FlumeInstance = flumeInstance(),
		url = brokerUrl(),
	): Promise<Broker> {
		const broker = redisBroker({ url })(instance);
		brokers.push(broker);

		await broker.connect(new AbortController().signal);
		return broker;
	}

	function asUser(name: string, server: string): string {
		const url = new URL(server);
		url.username = name;
		url.password = name;
		return url.toString();
	}

	async function aclUser(
		rules: string[],
	): Promise<
		AsyncDisposable & { readonly name: string; readonly url: string }
	> {
		const name = `flume-${random.id()}`;
		await inspector.aclSetUser(name, ["on", `>${name}`, ...rules]);
		return {
			name,
			url: asUser(name, brokerUrl()),
			[Symbol.asyncDispose]: async () => {
				await inspector.aclDelUser(name);
			},
		};
	}

	function errorReply(code: string) {
		return expect.objectContaining({
			constructor: SimpleError,
			message: expect.stringMatching(new RegExp(`^${code} `)),
		});
	}

	async function serverTimeMs(): Promise<number> {
		const [seconds, micros] = await inspector.time();
		return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
	}

	async function pending(topic: Topic): Promise<number> {
		const summary = await inspector.xPending(
			`flume:{${topic.name}}:stream`,
			"shipping:label",
		);
		return summary.pending;
	}

	async function namedConnections(prefix: string): Promise<string[]> {
		const clients = await inspector.clientList();
		return clients
			.map(({ name }) => name)
			.filter((name) => name.startsWith(prefix))
			.sort();
	}

	/** Parks a dead letter `frame <id>` at each stream id, written outside flume. */
	async function parked(
		subscription: SubscriptionAddress,
		...ids: string[]
	): Promise<void> {
		for (const id of ids)
			await inspector.xAdd(parkingStreamKey(subscription), id, {
				[DEAD_LETTER_FIELD]: `frame ${id}`,
			});
	}

	async function connectionsOf(
		instanceId: string,
	): Promise<{ id: number; name: string }[]> {
		const clients = await inspector.clientList();
		return clients
			.filter(({ name }) => name.startsWith(`flume:${instanceId}:`))
			.map(({ id, name }) => ({ id, name }))
			.sort((a, b) => a.name.localeCompare(b.name));
	}

	async function connectionNamesOf(instanceId: string): Promise<string[]> {
		return (await connectionsOf(instanceId)).map(({ name }) => name);
	}

	async function readingConnectionId(instance: FlumeInstance): Promise<number> {
		const clients = await inspector.clientList();
		const reader = clients.find(({ name }) =>
			name.startsWith(`flume:${instance.id}:read:`),
		);
		if (reader === undefined)
			throw new Error(`${instance.id} has no reading connection`);
		return reader.id;
	}

	async function groupsOf(topic: Topic): Promise<string[]> {
		const groups = await inspector.xInfoGroups(topicStreamKey(topic));
		return groups.map(({ name }) => String(name)).sort();
	}

	async function entry(key: string): Promise<StoredEntry> {
		const stored = await inspector.get(key);
		if (stored === null) throw new Error(`no record entry at ${key}`);
		return JSON.parse(stored);
	}

	describe("declare", () => {
		it("creates the topic stream with no entries and a last id of 0-1", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await inspector.xInfoStream(`flume:{${topic.name}}:stream`),
			).toEqual(
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
			);
		});

		it("creates the competing group at the stream's end", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await inspector.xInfoGroups(`flume:{${topic.name}}:stream`),
			).toEqual([
				expect.objectContaining({
					name: "shipping:label",
					"last-delivered-id": "0-1",
				}),
			]);
		});

		it("creates the competing subscription's parking stream with no entries", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await inspector.xInfoStream(
					`flume:{${topic.name}}:park:shipping:label`,
				),
			).toEqual(
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
			);
		});

		it("creates the competing subscription's redrive stream with no entries and its group at the start", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			const redrive = `flume:{${topic.name}}:redrive:shipping:label`;

			await new Declarer(broker.topology).declare(declaration(topic));

			expect([
				await inspector.xInfoStream(redrive),
				await inspector.xInfoGroups(redrive),
			]).toEqual([
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
				[
					expect.objectContaining({
						name: "shipping:label",
						"last-delivered-id": "0-0",
					}),
				],
			]);
		});

		it("indexes the subscription under its topic", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await inspector.sMembers(`flume:{${topic.name}}:subs`)).toEqual([
				"shipping:label",
			]);
		});

		it("refuses a stream key of another type without overwriting it", async () => {
			const topic = uniqueTopic();
			const key = `flume:{${topic.name}}:stream`;
			const broker = await connectedBroker();
			await inspector.set(key, "kept");

			const failure = await new Declarer(broker.topology)
				.declare(declaration(topic))
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect([failure, await inspector.get(key)]).toEqual([
				expect.objectContaining({
					name: "UnexpectedRedisTypeError",
					key,
					type: "string",
				}),
				"kept",
			]);
		});

		it("writes each record entry at the server time of the first declaration", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker(flumeInstance(new FakeClock()));
			const before = await serverTimeMs();

			await new Declarer(broker.topology).declare(declaration(topic));

			const after = await serverTimeMs();
			const topicEntry = await entry(`flume:{${topic.name}}:topic`);
			const subscriptionEntry = await entry(
				`flume:{${topic.name}}:sub:shipping:label`,
			);
			expect(topicEntry).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: expect.any(Number),
				state: "active",
				settings: {
					strategy: "untilAcknowledged",
					maxAgeMs: HOUR_MS,
					deduplicationWindowMs: DEFAULT_DEDUPLICATION_WINDOW_MS,
				},
			});
			expect(subscriptionEntry).toEqual({
				version: 1,
				owner: "shipping",
				declaredAt: expect.any(Number),
				state: "active",
				settings: {
					delivery: "competing",
					leaseMs: 30_000,
					maxAttempts: 3,
					parkingAgeMs: DEFAULT_PARKING_AGE_MS,
				},
			});
			expect(topicEntry.declaredAt).toBeWithin(before, after + 1);
			expect(subscriptionEntry.declaredAt).toBeWithin(before, after + 1);
		});

		it("changes nothing a first declaration made when declared again", async () => {
			const topic = uniqueTopic();
			const first = await connectedBroker();
			await new Declarer(first.topology).declare(declaration(topic));
			await first.publish(
				topic,
				new Uint8Array([1]),
				new EventId({ producer: "billing", value: "e-1" }),
			);
			const firstEntry = await entry(`flume:{${topic.name}}:topic`);
			const second = await connectedBroker();

			await new Declarer(second.topology).declare(declaration(topic));

			expect(await entry(`flume:{${topic.name}}:topic`)).toEqual(firstEntry);
			expect(await inspector.xLen(`flume:{${topic.name}}:stream`)).toBe(1);
		});
	});

	describe("when a subscription's parking stream was deleted outside flume", () => {
		async function parkingDeleted(topic: Topic) {
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			await inspector.del(`flume:{${topic.name}}:park:shipping:label`);

			return { store: broker.topology, sub: declared.subscriptions[0] };
		}

		it("finds the position absent with its parking lost", async () => {
			const { store, sub } = await parkingDeleted(uniqueTopic());

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["parking"] });
		});

		it("finds both its messages and its parking lost when its group went too", async () => {
			const topic = uniqueTopic();
			const { store, sub } = await parkingDeleted(topic);
			await inspector.xGroupDestroy(
				`flume:{${topic.name}}:stream`,
				"shipping:label",
			);

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({
				kind: "absent",
				lost: ["messages", "parking"],
			});
		});

		it("creates the parking stream again and keeps what the group has read", async () => {
			const topic = uniqueTopic();
			const { store, sub } = await parkingDeleted(topic);
			const stream = `flume:{${topic.name}}:stream`;
			await inspector.xAdd(stream, "*", { envelope: "held" });

			await store.createPosition(sub, "new");

			expect([
				await inspector.xInfoStream(
					`flume:{${topic.name}}:park:shipping:label`,
				),
				await inspector.xInfoGroups(stream),
			]).toEqual([
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
				[expect.objectContaining({ name: "shipping:label", lag: 1 })],
			]);
		});
	});

	describe("when a sweep deletes a stream between the check that it exists and the read of its groups", () => {
		const connections = new OpenedConnections();
		let control: RedisConnection;

		beforeAll(async () => {
			control = await connections.open("inspect-test");
		});

		afterAll(() => connections.close());

		/** Deletes `stream` just before the store reads its groups, as a sweep that deletes it after the store found it present. */
		function deletingBeforeGroupsRead(stream: string): RedisConnection {
			return intercepting(control, "xInfoGroups", async (original, key) => {
				if (key === stream) await inspector.del(stream);
				return original(key);
			});
		}

		it.each([
			["topic", (sub: Subscription) => topicStreamKey(sub.topic)],
			["redrive", (sub: Subscription) => redriveStreamKey(sub)],
		])(
			"finds the position absent when the %s stream goes",
			async (_, streamOf) => {
				const broker = await connectedBroker();
				const declared = declaration(uniqueTopic());
				await new Declarer(broker.topology).declare(declared);
				const sub = declared.subscriptions[0];
				const store = new RedisTopologyStore(
					deletingBeforeGroupsRead(streamOf(sub)),
					new RedisTransactions(control),
					"0123456789abcdef",
				);

				const position = await store.inspectPosition(sub).then(
					(found) => found,
					(failure) => failure,
				);

				expect(position).toEqual({ kind: "absent", lost: ["messages"] });
			},
		);
	});

	describe("when a subscription's redrive stream was deleted outside flume", () => {
		async function redriveDeleted(topic: Topic) {
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			const redrive = `flume:{${topic.name}}:redrive:shipping:label`;
			await inspector.del(redrive);

			return {
				store: broker.topology,
				sub: declared.subscriptions[0],
				redrive,
			};
		}

		it("finds the position absent", async () => {
			const { store, sub } = await redriveDeleted(uniqueTopic());

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["messages"] });
		});

		it("finds the position absent while the stream is back without its group", async () => {
			const { store, sub, redrive } = await redriveDeleted(uniqueTopic());
			await inspector.xAdd(redrive, "*", { envelope: "redriven" });

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["messages"] });
		});

		it("creates the group again at the start of what the stream holds", async () => {
			const { store, sub, redrive } = await redriveDeleted(uniqueTopic());
			await inspector.xAdd(redrive, "*", { envelope: "redriven" });

			await store.createPosition(sub, "new");

			expect(await inspector.xInfoGroups(redrive)).toEqual([
				expect.objectContaining({ name: "shipping:label", lag: 1 }),
			]);
		});
	});

	describe("when a position starts from what its topic retains", () => {
		async function retainedStart(topic: Topic, starts = 1): Promise<void> {
			const broker = await connectedBroker();
			const { topics, subscriptions } = declaration(topic);
			await broker.topology.createTopic(topics[0]);

			for (let start = 0; start < starts; start++)
				await broker.topology.createPosition(subscriptions[0], "retained");
		}

		it("creates the group at the stream's start", async () => {
			const topic = uniqueTopic();

			await retainedStart(topic);

			expect(
				await inspector.xInfoGroups(`flume:{${topic.name}}:stream`),
			).toEqual([
				expect.objectContaining({
					name: "shipping:label",
					"last-delivered-id": "0-0",
				}),
			]);
		});

		it("raises the topic's retained start counter", async () => {
			const topic = uniqueTopic();

			await retainedStart(topic);

			expect(await inspector.get(`flume:{${topic.name}}:starts`)).toBe("1");
		});

		it("raises the counter again when the group exists already", async () => {
			const topic = uniqueTopic();

			await retainedStart(topic, 2);

			expect(await inspector.get(`flume:{${topic.name}}:starts`)).toBe("2");
		});

		it("refuses a retained start on a missing topic stream as lost", async () => {
			const broker = await connectedBroker();
			const { subscriptions } = declaration(uniqueTopic());

			const failure = await broker.topology
				.createPosition(subscriptions[0], "retained")
				.then(
					() => undefined,
					(error: unknown) => error,
				);

			expect(failure).toBeInstanceOf(TopologyLostError);
		});
	});

	describe("retire", () => {
		async function declaredThenRetired(topic: Topic): Promise<Declarer> {
			const broker = await connectedBroker();
			const declarer = new Declarer(broker.topology);
			await declarer.declare(declaration(topic));
			await declarer.retire(
				new SubscriptionAddress({
					topic,
					namespace: "shipping",
					name: "label",
				}),
			);

			return declarer;
		}

		it("deletes a retired subscription's parking stream", async () => {
			const topic = uniqueTopic();

			await declaredThenRetired(topic);

			expect(
				await inspector.exists(`flume:{${topic.name}}:park:shipping:label`),
			).toBe(0);
		});

		it("deletes a retired subscription's redrive stream", async () => {
			const topic = uniqueTopic();

			await declaredThenRetired(topic);

			expect(
				await inspector.exists(`flume:{${topic.name}}:redrive:shipping:label`),
			).toBe(0);
		});

		it("deletes the topic stream, its subscription index, its retained start counter, its gap totals, its sweep intents and its sweep lock", async () => {
			const topic = uniqueTopic();
			const declarer = await declaredThenRetired(topic);
			await inspector.incr(`flume:{${topic.name}}:starts`);
			await inspector.hSet(`flume:{${topic.name}}:gaps`, "shipping:label", "1");
			await inspector.xAdd(`flume:{${topic.name}}:intent`, "*", {
				trimmed: "topic",
			});
			await inspector.set(`flume:{${topic.name}}:sweep`, "another", {
				expiration: { type: "PX", value: 60_000 },
			});

			await declarer.retireTopic(topic, "billing");

			expect(
				await inspector.exists([
					`flume:{${topic.name}}:stream`,
					`flume:{${topic.name}}:subs`,
					`flume:{${topic.name}}:starts`,
					`flume:{${topic.name}}:gaps`,
					`flume:{${topic.name}}:intent`,
					`flume:{${topic.name}}:sweep`,
				]),
			).toBe(0);
		});

		describe("when the index holds a member no subscription's group name has", () => {
			it("retires the topic", async () => {
				const topic = uniqueTopic();
				const declarer = await declaredThenRetired(topic);
				await inspector.sAdd(`flume:{${topic.name}}:subs`, "x");

				await declarer.retireTopic(topic, "billing");

				expect(await inspector.exists(`flume:{${topic.name}}:stream`)).toBe(0);
			});
		});

		describe("when the index holds a subscription with no entry", () => {
			it("retires the topic", async () => {
				const topic = uniqueTopic();
				const declarer = await declaredThenRetired(topic);
				await inspector.sAdd(`flume:{${topic.name}}:subs`, "shipping:ghost");

				await declarer.retireTopic(topic, "billing");

				expect(await inspector.exists(`flume:{${topic.name}}:stream`)).toBe(0);
			});
		});
	});

	describe("when a broadcast instance is gone without stopping", () => {
		const AGE_MS = 60_000;
		const THRESHOLD_MS = 3 * MIN_LEASE_MS;
		const GONE_INSTANCE = "00000000deadbeef";

		function refreshingCache(topic: Topic, probe = new FakeProbe()): Flume {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
				probe,
			});
			flumes.push(flume);
			flume.topic(topic.name, {
				retention: Retention.window({ maxAgeMs: AGE_MS }),
			});
			flume.on(topic.name, "refresh-cache", new RecordingHandler(), {
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
			});
			return flume;
		}

		it("destroys its position's group once two observations a threshold apart show it idle, and never the group of a live instance blocked in a read", async () => {
			const topic = uniqueTopic();
			const probes = [new FakeProbe(), new FakeProbe()];
			const live = probes.map((probe) => refreshingCache(topic, probe));
			await Promise.all(live.map((flume) => flume.start()));
			const stream = topicStreamKey(topic);
			const read = `billing:refresh-cache:b:${GONE_INSTANCE}`;
			const neverRead = `billing:refresh-cache:b:${GONE_INSTANCE.replace("d", "c")}`;
			await inspector.xGroupCreate(stream, read, "$");
			await inspector.xReadGroup(read, GONE_INSTANCE, { key: stream, id: ">" });
			await inspector.xGroupCreate(stream, neverRead, "$");
			const gone = systemClock.monotonicNow();

			await pollUntil(
				"the groups of the gone instances are destroyed",
				async () => {
					const groups = await groupsOf(topic);
					return !groups.includes(read) && !groups.includes(neverRead);
				},
				THRESHOLD_MS + 4 * sweepPeriodMs(AGE_MS),
				systemClock,
			);

			expect({
				waitedAThreshold: systemClock.monotonicNow() - gone >= THRESHOLD_MS,
				groups: await groupsOf(topic),
				liveGaps: probes.flatMap((probe) => probe.gapCalls),
			}).toEqual({
				waitedAThreshold: true,
				groups: live
					.map((flume) => `billing:refresh-cache:b:${flume.instanceId}`)
					.sort(),
				liveGaps: [],
			});
		}, 90_000);

		it("destroys the group of every instance of a retired broadcast subscription, a gone instance's included", async () => {
			const topic = uniqueTopic();
			const live = refreshingCache(topic);
			await live.start();
			const stream = topicStreamKey(topic);
			await inspector.xGroupCreate(
				stream,
				`billing:refresh-cache:b:${GONE_INSTANCE}`,
				"$",
			);
			const retiring = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
				probe: new FakeProbe(),
			});
			flumes.push(retiring);

			await retiring.retire([
				{ topic: topic.name, subscription: "refresh-cache" },
			]);

			expect(await groupsOf(topic)).toEqual([]);
		});
	});

	describe("when the one slot of a live broadcast instance stays busy past its threshold across a reconnect", () => {
		const AGE_MS = 60_000;
		/** A gone instance's group is destroyed within the threshold and four sweeps. */
		const REMOVED_WITHIN_MS = 3 * MIN_LEASE_MS + 4 * sweepPeriodMs(AGE_MS);

		function refreshingCache(
			topic: Topic,
			url: string,
			handler: EventHandler,
			probe: FakeProbe,
		): Flume {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url }),
				probe,
			});
			flumes.push(flume);
			flume.topic(topic.name, {
				retention: Retention.window({ maxAgeMs: AGE_MS }),
			});
			flume.on(topic.name, "refresh-cache", handler, {
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
				slots: 1,
			});
			return flume;
		}

		it("keeps the instance's group until a gone instance's group is destroyed, and it delivers again once the slot frees", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const handler = new HeldHandler();
			const probes = [new FakeProbe(), new FakeProbe()];
			const busy = refreshingCache(topic, proxy.url, handler, probes[0]);
			const observer = refreshingCache(
				topic,
				brokerUrl(),
				new RecordingHandler(),
				probes[1],
			);
			await Promise.all([busy.start(), observer.start()]);
			const group = `billing:refresh-cache:b:${busy.instanceId}`;
			await busy.emit(topic.name, "refresh");
			await pollUntil(
				"the slot is held",
				() => handler.running === 1,
				5_000,
				systemClock,
			);

			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the busy instance reads disconnected",
				() => !busy.status().connected,
				5_000,
				systemClock,
			);
			await pollUntil(
				"an extension is refused while disconnected",
				() =>
					probes[0].ackFailedCalls.some(({ msg }) => msg.stage === "extend"),
				5_000,
				systemClock,
			);
			proxy.acceptNew();
			await pollUntil(
				"the busy instance reads connected again",
				() => busy.status().connected,
				10_000,
				systemClock,
			);
			const stream = topicStreamKey(topic);
			const gone = "billing:refresh-cache:b:00000000deadbeef";
			await inspector.xGroupCreate(stream, gone, "$");
			await inspector.xReadGroup(gone, "00000000deadbeef", {
				key: stream,
				id: ">",
			});

			await pollUntil(
				"the group of the gone instance is destroyed",
				async () => !(await groupsOf(topic)).includes(gone),
				REMOVED_WITHIN_MS,
				systemClock,
			);
			const groups = await groupsOf(topic);
			handler.release();
			await busy.emit(topic.name, "refresh again");

			await pollUntil(
				"the next message is delivered",
				() => handler.running === 2,
				10_000,
				systemClock,
			);
			await busy.stop();
			expect({
				kept: groups.includes(group),
				gaps: probes.flatMap((probe) => probe.gapCalls),
			}).toEqual({ kept: true, gaps: [] });
		}, 90_000);
	});

	describe("when a record entry key holds another type", () => {
		it("ends only that entry's subscription with reason invalid-record and leaves the key", async () => {
			const topic = uniqueTopic();
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
				probe: new FakeProbe(),
			});
			flumes.push(flume);
			flume.topic(topic.name);
			flume.on(topic.name, "charge", new RecordingHandler());
			flume.on(topic.name, "refund", new RecordingHandler());
			const key = `flume:{${topic.name}}:sub:billing:charge`;
			await inspector.hSet(key, "f", "v");

			await flume.start();

			await pollUntil(
				"the other subscription runs",
				() =>
					flume
						.status()
						.subscriptions.some(
							({ name, state }) =>
								name === "refund" && state.status === "running",
						),
				5_000,
				systemClock,
			);
			expect({
				states: flume
					.status()
					.subscriptions.map(({ name, state }) => [
						name,
						state.status === "terminal" ? state.reason : state.status,
					]),
				key: await inspector.type(key),
			}).toEqual({
				states: [
					["charge", "invalid-record"],
					["refund", "running"],
				],
				key: "hash",
			});
		});
	});

	describe("when a topic stream holds an entry written outside flume", () => {
		function framed(payload: string): Buffer {
			return Buffer.from(
				Envelope.encode(
					{
						id: new EventId({ producer: "billing", value: "foreign" }),
						dispatchedAt: new SystemClock().now(),
					},
					new TextEncoder().encode(payload),
				),
			);
		}

		const foreign = [
			{
				shape: "a field beyond its envelope",
				fields: () => ({
					[ENVELOPE_FIELD]: framed('"charge"'),
					note: "written outside flume",
				}),
			},
			{
				shape: "an envelope above the frame limit",
				fields: () => ({
					[ENVELOPE_FIELD]: Buffer.concat([
						framed('"charge"'),
						Buffer.alloc(MAX_LIVE_FRAME_BYTES),
					]),
				}),
			},
		];

		it.each(foreign)(
			"parks an entry with $shape once as invalid-envelope and acknowledges it without running its handler",
			async ({ fields }) => {
				const topic = uniqueTopic();
				const probe = new FakeProbe();
				const handler = new RecordingHandler();
				const flume = new Flume({
					namespace: "billing",
					broker: redisBroker({ url: brokerUrl() }),
					probe,
				});
				flumes.push(flume);
				flume.topic(topic.name);
				flume.on(topic.name, "charge", handler);
				await flume.start();

				await inspector.xAdd(topicStreamKey(topic), "*", fields());
				await pollUntil(
					"the entry is parked",
					() => probe.parkedCalls.length > 0,
					5_000,
					systemClock,
				);

				expect({
					runs: handler.events.length,
					parked: (await flume.parked(topic.name, "charge", { limit: 10 })).map(
						(message) =>
							message.kind === "undecodable"
								? message.error
								: [message.cause, message.deliveryCount],
					),
					pending: (
						await inspector.xPending(topicStreamKey(topic), "billing:charge")
					).pending,
				}).toEqual({
					runs: 0,
					parked: [["invalid-envelope", 1]],
					pending: 0,
				});
			},
		);
	});

	describe("when two compare-and-sets replace one entry at once", () => {
		it("lets only one of them replace it", async () => {
			const broker = await connectedBroker();
			const entry = { kind: "topic", topic: uniqueTopic() } as const;
			const [current, first, second] = ["current", "first", "second"].map(
				(text) => new TextEncoder().encode(text),
			);
			await broker.topology.createEntry(entry, current);

			const replaced = await Promise.all([
				broker.topology.replaceEntry(entry, { current, next: first }),
				broker.topology.replaceEntry(entry, { current, next: second }),
			]);

			expect(replaced.filter(Boolean)).toHaveLength(1);
		});
	});

	describe("when a compare-and-set cannot read the entry it replaces", () => {
		it("leaves no watch behind to abort the next compare-and-set", async () => {
			const broker = await connectedBroker();
			const unreadable = uniqueTopic();
			const other = uniqueTopic();
			const [one, two] = ["one", "two"].map((text) =>
				new TextEncoder().encode(text),
			);
			await inspector.hSet(`flume:{${unreadable.name}}:topic`, "f", "v");
			const failed = await broker.topology
				.replaceEntry(
					{ kind: "topic", topic: unreadable },
					{ current: one, next: two },
				)
				.then(
					() => "resolved",
					() => "rejected",
				);
			await broker.topology.createEntry({ kind: "topic", topic: other }, one);
			await inspector.del(`flume:{${unreadable.name}}:topic`);

			const replaced = await broker.topology.replaceEntry(
				{ kind: "topic", topic: other },
				{ current: one, next: two },
			);

			expect({ failed, replaced }).toEqual({
				failed: "rejected",
				replaced: true,
			});
		});
	});

	describe("publish", () => {
		it("rejects a publish to a missing topic stream as lost without creating it", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			const rejection = await broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.catch((reason: unknown) => reason);

			expect(rejection).toBeInstanceOf(PublishRejectedError);
			expect(rejection).toHaveProperty("reason", "lost");
			expect(await inspector.exists(`flume:{${topic.name}}:stream`)).toBe(0);
		});

		it("rejects a publish as lost when a key of another type holds the topic stream's name", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			await inspector.set(topicStreamKey(topic), "not a stream");

			const rejection = await broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.catch((reason: unknown) => reason);

			expect(rejection).toEqual(
				expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "lost",
				}),
			);
		});

		it("rejects as permission when its user may not append to the topic, keeping the server's error and storing nothing", async () => {
			const topic = uniqueTopic();
			await new Declarer((await connectedBroker()).topology).declare(
				declaration(topic),
			);
			await using user = await aclUser(["~*", "&*", "+@all", "-xadd"]);
			const broker = await connectedBroker(flumeInstance(), user.url);
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const rejection = await broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);

			expect({
				rejection,
				stored: await inspector.xLen(`flume:{${topic.name}}:stream`),
			}).toEqual({
				rejection: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "permission",
					eventId,
					cause: errorReply("NOPERM"),
				}),
				stored: 0,
			});
		});

		it("refuses as disconnected on a connection it reopened until the server has said it takes writes", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await connectedBroker(instance, proxy.url);
			await new Declarer(broker.topology).declare(declaration(topic));
			const [publishing = 0] = await connectionIdsNamed(
				inspector,
				connectionName(instance, "publish"),
			);
			const unanswered = proxy.dropRepliesAfter("\r\nINFO\r\n");
			await inspector.clientKill({ filter: "ID", id: publishing });
			await unanswered;

			const refusal = await rejectionOf(
				broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable, so nothing queues", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			await new Declarer(broker.topology).declare(declaration(topic));
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const refusal = await broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
					eventId,
				}),
			);
		});
	});

	it("sends nothing to the server for an emit a byte over the payload bound", async () => {
		const topic = uniqueTopic();
		const flume = new Flume({
			namespace: "billing",
			broker: redisBroker({ url: brokerUrl() }),
			probe: new FakeProbe(),
		});
		flumes.push(flume);
		flume.topic(topic.name, {
			retention: Retention.window({ maxAgeMs: HOUR_MS }),
		});
		await flume.start();

		let rejection: unknown;
		const commands = await monitored(inspector, async () => {
			rejection = await rejectionOf(
				flume.emitEncoded(topic.name, new Uint8Array(MAX_PAYLOAD_BYTES + 1)),
			);
		});

		expect({
			rejection,
			appends: commands.filter(({ args }) => args[0] === "XADD"),
		}).toEqual({
			rejection: expect.objectContaining({
				constructor: PublishRejectedError,
				reason: "frame-too-large",
			}),
			appends: [],
		});
	});

	describe("publish with deduplication on", () => {
		async function deduplicating(
			options: { url?: string; deduplicationConnections?: number } = {},
			instance: FlumeInstance = flumeInstance(),
		): Promise<Broker> {
			const broker = redisBroker({
				url: options.url ?? brokerUrl(),
				deduplication: true,
				deduplicationConnections: options.deduplicationConnections,
			})(instance);
			brokers.push(broker);

			await broker.connect(new AbortController().signal);
			return broker;
		}

		async function declaredWithWindow(
			broker: Broker,
			topic: Topic,
		): Promise<void> {
			await new Declarer(broker.topology).declare({
				...declaration(topic),
				topics: [
					new TopicDeclaration({
						topic,
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
					}),
				],
			});
		}

		function published(
			broker: Broker,
			topic: Topic,
			eventId: EventId,
		): Promise<unknown> {
			return broker
				.publish(topic, new TextEncoder().encode(eventId.value), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);
		}

		it("stores each of 500 events raced over 16 connections once", async () => {
			const topic = uniqueTopic();
			const racers = [
				await deduplicating({ deduplicationConnections: 8 }),
				await deduplicating({ deduplicationConnections: 8 }),
			];
			await declaredWithWindow(racers[0] as Broker, topic);
			const ids = Array.from({ length: 500 }, (_, i) => `e-${i}`);

			await Promise.all(
				ids.flatMap((value) =>
					racers.map((broker) =>
						broker.publish(
							topic,
							new TextEncoder().encode(value),
							new EventId({ producer: "billing", value }),
						),
					),
				),
			);

			const stored = await inspector.xRange(topicStreamKey(topic), "-", "+");
			expect(
				(stored ?? []).map(({ message }) => message[ENVELOPE_FIELD]).sort(),
			).toEqual(ids.sort());
		});

		it("rejects an event and its retry as lost once its topic stream was deleted, though the first stored it", async () => {
			const topic = uniqueTopic();
			const broker = await deduplicating();
			await declaredWithWindow(broker, topic);
			const eventId = new EventId({ producer: "billing", value: "e-1" });
			await broker.publish(topic, new Uint8Array([1]), eventId);
			await inspector.del(topicStreamKey(topic));

			const retry = await published(broker, topic, eventId);
			const fresh = await published(
				broker,
				topic,
				new EventId({ producer: "billing", value: "e-2" }),
			);

			expect({ retry, fresh }).toEqual({
				retry: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "lost",
					eventId,
				}),
				fresh: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "lost",
				}),
			});
		});

		it("rejects an event as retired once its topic's entry is a tombstone", async () => {
			const topic = uniqueTopic();
			const broker = await deduplicating();
			await declaredWithWindow(broker, topic);
			const stored = await entry(topicEntryKey(topic));
			await inspector.set(
				topicEntryKey(topic),
				JSON.stringify({ ...stored, state: "retired" }),
			);
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const rejection = await published(broker, topic, eventId);

			expect({
				rejection,
				stored: await inspector.xLen(topicStreamKey(topic)),
			}).toEqual({
				rejection: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "retired",
					eventId,
				}),
				stored: 0,
			});
		});

		it("rejects as permission when its user may not append to the topic, storing nothing and leaving no marker", async () => {
			const topic = uniqueTopic();
			await declaredWithWindow(await connectedBroker(), topic);
			await using user = await aclUser(["~*", "&*", "+@all", "-xadd"]);
			const broker = await deduplicating({ url: user.url });
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const rejection = await published(broker, topic, eventId);

			expect({
				rejection,
				stored: await inspector.xLen(topicStreamKey(topic)),
				marker: await inspector.exists(publishMarkerKey(topic, eventId)),
			}).toEqual({
				rejection: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "permission",
					eventId,
				}),
				stored: 0,
				marker: 0,
			});
		});

		it("publishes over its deduplication connections in place of the publishing connection", async () => {
			const instance = flumeInstance();
			await deduplicating({ deduplicationConnections: 3 }, instance);

			expect(await connectionNamesOf(instance.id)).toEqual([
				`flume:${instance.id}:control`,
				`flume:${instance.id}:publish:1`,
				`flume:${instance.id}:publish:2`,
				`flume:${instance.id}:publish:3`,
				`flume:${instance.id}:transaction`,
			]);
		});

		it("runs one deduplicated emit at a time on each deduplication connection under 32 concurrent emits", async () => {
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await deduplicating({}, instance);
			await declaredWithWindow(broker, topic);

			const commands = await monitored(inspector, async () => {
				await Promise.all(
					Array.from({ length: 32 }, (_, order) =>
						broker.publish(
							topic,
							new Uint8Array([order]),
							new EventId({ producer: "billing", value: `e-${order}` }),
						),
					),
				);
			});

			const pooled = commands.filter(({ connection }) =>
				connection.startsWith(`flume:${instance.id}:publish:`),
			);
			const overlapping = new Set<string>();
			const open = new Set<string>();
			for (const { connection, args } of pooled) {
				const command = args[0]?.toUpperCase();
				if (command === "WATCH") {
					if (open.has(connection)) overlapping.add(connection);
					open.add(connection);
				}
				if (command === "EXEC" || command === "UNWATCH")
					open.delete(connection);
			}
			expect({
				emits: pooled.filter(({ args }) => args[0]?.toUpperCase() === "XADD")
					.length,
				connections: new Set(pooled.map(({ connection }) => connection)).size,
				overlapping: [...overlapping],
			}).toEqual({ emits: 32, connections: 16, overlapping: [] });
		});

		it("opens 16 deduplication connections when the options name no number", async () => {
			const instance = flumeInstance();
			await deduplicating({}, instance);

			expect(
				(await connectionNamesOf(instance.id)).filter((name) =>
					name.startsWith(`flume:${instance.id}:publish:`),
				),
			).toHaveLength(16);
		});

		describe("when writes to its topic's entry abort its transaction", () => {
			async function entryRewrittenAtExec(
				proxy: FaultProxy,
				topic: Topic,
			): Promise<void> {
				await proxy.stallOn("EXEC");
				const moved = `${topicEntryKey(topic)}:moved`;
				await inspector.rename(topicEntryKey(topic), moved);
				await inspector.rename(moved, topicEntryKey(topic));
			}

			it("stores it once on a later attempt", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				const broker = await deduplicating({ url: proxy.url });
				await declaredWithWindow(broker, topic);
				const rewritten = entryRewrittenAtExec(proxy, topic);

				const publishing = published(
					broker,
					topic,
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await rewritten;
				proxy.resume();

				expect([
					await publishing,
					await inspector.xLen(topicStreamKey(topic)),
				]).toEqual(["published", 1]);
			});

			it("rejects it as unknown once its attempts outlast the longest publish deadline, storing nothing", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const clock = new FakeClock();
				const topic = uniqueTopic();
				const broker = await deduplicating(
					{ url: proxy.url },
					flumeInstance(clock),
				);
				await declaredWithWindow(broker, topic);
				const rewritten = entryRewrittenAtExec(proxy, topic);

				const publishing = published(
					broker,
					topic,
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await rewritten;
				clock.advance(MAX_PUBLISH_DEADLINE_MS);
				proxy.resume();

				expect([
					await publishing,
					await inspector.xLen(topicStreamKey(topic)),
				]).toEqual([
					expect.objectContaining({
						constructor: PublishUnknownError,
						reason: "deadline",
					}),
					0,
				]);
			});
		});

		it("refuses as disconnected on a connection it reopened until the server has said it takes writes", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await deduplicating(
				{ url: proxy.url, deduplicationConnections: 1 },
				instance,
			);
			await new Declarer(broker.topology).declare(declaration(topic));
			const [publishing = 0] = await connectionIdsNamed(
				inspector,
				deduplicationConnectionName(instance, 1),
			);
			const unanswered = proxy.dropRepliesAfter("\r\nINFO\r\n");
			await inspector.clientKill({ filter: "ID", id: publishing });
			await unanswered;

			const refusal = await rejectionOf(
				broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				),
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
				}),
			);
		});
	});

	describe("entry read", () => {
		it("refuses as permission when its user may not read the entry, keeping the server's error", async () => {
			await using user = await aclUser(["~*", "&*", "+@all", "-get"]);
			const broker = await connectedBroker(flumeInstance(), user.url);

			const refusal = await broker.topology
				.readEntry({ kind: "topic", topic: uniqueTopic() })
				.then(
					() => "read",
					(error: unknown) => error,
				);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: errorReply("NOPERM"),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await broker.topology
				.readEntry({ kind: "topic", topic: uniqueTopic() })
				.then(
					() => "read",
					(error: unknown) => error,
				);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});
	});

	describe("topic length", () => {
		it("reads how many entries the topic's stream holds", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker(flumeInstance());
			await new Declarer(broker.topology).declare(declaration(topic));
			await publishEach(broker, topic, ["e-1", "e-2"]);

			const length = await broker.topology.topicLength(topic);

			expect(length).toBe(2);
		});

		it("refuses as permission when its user may not read the stream's length, keeping the server's error", async () => {
			await using user = await aclUser(["~*", "&*", "+@all", "-xlen"]);
			const broker = await connectedBroker(flumeInstance(), user.url);

			const refusal = await broker.topology.topicLength(uniqueTopic()).then(
				() => "read",
				(error: unknown) => error,
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: errorReply("NOPERM"),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await broker.topology.topicLength(uniqueTopic()).then(
				() => "read",
				(error: unknown) => error,
			);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});
	});

	describe("parking listing", () => {
		async function listing(
			broker: Broker,
			subscription: SubscriptionAddress,
			page: ParkingPage,
		): Promise<unknown> {
			return broker.parking
				.list(subscription, page, new AbortController().signal)
				.catch((error: unknown) => error);
		}

		it("lists a page of the subscription's entries oldest first after a listed position, each at its stream id", async () => {
			const charge = chargeOf(uniqueTopic());
			await parked(charge, "1-0", "2-0", "3-0", "4-0");
			const broker = await connectedBroker();

			const page = await listing(broker, charge, { limit: 2, after: "1-0" });

			expect(page).toEqual([
				{ kind: "frame", position: "2-0", frame: Buffer.from("frame 2-0") },
				{ kind: "frame", position: "3-0", frame: Buffer.from("frame 3-0") },
			]);
		});

		it("lists an entry with a field other than its dead letter as unreadable", async () => {
			const charge = chargeOf(uniqueTopic());
			await inspector.xAdd(parkingStreamKey(charge), "1-0", {
				[DEAD_LETTER_FIELD]: "frame",
				note: "written outside flume",
			});
			await inspector.xAdd(parkingStreamKey(charge), "2-0", {
				note: "foreign",
			});
			const broker = await connectedBroker();

			const page = await listing(broker, charge, { limit: 10 });

			expect(page).toEqual([
				{
					kind: "unreadable",
					position: "1-0",
					error: new InvalidDeadLetterError("fields"),
				},
				{
					kind: "unreadable",
					position: "2-0",
					error: new InvalidDeadLetterError("fields"),
				},
			]);
		});

		it("lists nothing for a subscription with no parking stream", async () => {
			const broker = await connectedBroker();

			const page = await listing(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(page).toEqual([]);
		});

		it("lists nothing after the largest stream id", async () => {
			const charge = chargeOf(uniqueTopic());
			await inspector.xAdd(parkingStreamKey(charge), "1-0", {
				[DEAD_LETTER_FIELD]: "frame",
			});
			const broker = await connectedBroker();

			const page = await listing(broker, charge, {
				limit: 10,
				after: "18446744073709551615-18446744073709551615",
			});

			expect(page).toEqual([]);
		});

		it.each([
			["not a stream id", "next"],
			["a stream id missing its sequence", "1"],
			["a stream id with a leading zero", "01-0"],
			["a stream id whose time is past the largest", "18446744073709551616-0"],
			[
				"a stream id whose sequence is past the largest",
				"0-18446744073709551616",
			],
		])("refuses an after that is %s", async (_, after) => {
			const broker = await connectedBroker();

			const refusal = await listing(broker, chargeOf(uniqueTopic()), {
				limit: 10,
				after,
			});

			expect(refusal).toEqual(
				new InvalidFlumeConfigurationError({
					field: "parked.after",
					requirement: "a position a listing returned",
				}),
			);
		});

		it("rejects as lost when the parking key holds another type, keeping the server's error", async () => {
			const charge = chargeOf(uniqueTopic());
			await inspector.set(parkingStreamKey(charge), "not a stream");
			const broker = await connectedBroker();

			const refusal = await listing(broker, charge, { limit: 10 });

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyLostError,
					cause: errorReply("WRONGTYPE"),
				}),
			);
		});

		it("refuses as permission when its user may not read the parking stream, keeping the server's error", async () => {
			await using user = await aclUser(["~*", "&*", "+@all", "-xrange"]);
			const broker = await connectedBroker(flumeInstance(), user.url);

			const refusal = await listing(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: errorReply("NOPERM"),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await listing(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});
	});

	describe("when the signal of a parking listing aborts before the server answers", () => {
		it("rejects with the signal's reason", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = chargeOf(uniqueTopic());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			const deadline = new AbortController();
			const reading = proxy.stallOn("XRANGE");
			const listed = rejectionOf(
				broker.parking.list(charge, { limit: 1 }, deadline.signal),
			);
			await reading;

			deadline.abort(new Error("the listing ran out of time"));

			expect(await listed).toEqual(new Error("the listing ran out of time"));
			proxy.resume();
		});
	});

	const frameMover: RedriveRules = {
		admit: () => {},
		choose: (entry) =>
			entry.kind === "frame"
				? { kind: "move", envelope: entry.frame }
				: { kind: "skip" },
	};

	describe("parking redrive", () => {
		/** Redrives pages of two until a redrive moves nothing. */
		async function redriveUntilEmpty(
			broker: Broker,
			subscription: SubscriptionAddress,
		): Promise<void> {
			let moved: number;
			do {
				({ moved } = await broker.parking.redrive(
					subscription,
					{ limit: 2 },
					frameMover,
					new AbortController().signal,
				));
			} while (moved > 0);
		}

		async function redriving(
			broker: Broker,
			subscription: SubscriptionAddress,
			page: ParkingPage,
			rules: RedriveRules = frameMover,
		): Promise<unknown> {
			return broker.parking
				.redrive(subscription, page, rules, new AbortController().signal)
				.catch((error: unknown) => error);
		}

		async function stillParked(
			subscription: SubscriptionAddress,
		): Promise<string[]> {
			const entries = await inspector.xRange(
				parkingStreamKey(subscription),
				"-",
				"+",
			);
			return (entries ?? []).map(({ id }) => id);
		}

		async function redriven(
			subscription: SubscriptionAddress,
		): Promise<Record<string, string>[]> {
			const entries = await inspector.xRange(
				redriveStreamKey(subscription),
				"-",
				"+",
			);
			return (entries ?? []).map(({ message }) => ({ ...message }));
		}

		/** A charge subscription with its redrive stream, and a dead letter parked at each stream id. */
		async function redrivable(...ids: string[]): Promise<SubscriptionAddress> {
			const charge = chargeOf(uniqueTopic());
			await inspector.xGroupCreate(
				redriveStreamKey(charge),
				"billing:charge",
				"0",
				{ MKSTREAM: true },
			);
			await parked(charge, ...ids);
			return charge;
		}

		it("moves the page's chosen entries oldest first into the subscription's redrive stream and deletes them from its parking", async () => {
			const charge = await redrivable("1-0", "2-0", "3-0");
			const broker = await connectedBroker();

			const outcome = await redriving(broker, charge, { limit: 2 });

			expect({
				outcome,
				redriven: await redriven(charge),
				parked: await stillParked(charge),
			}).toEqual({
				outcome: { moved: 2, skipped: [], last: "2-0" },
				redriven: [{ envelope: "frame 1-0" }, { envelope: "frame 2-0" }],
				parked: ["3-0"],
			});
		});

		it("leaves an entry its rules skip parked and returns it", async () => {
			const charge = await redrivable();
			await inspector.xAdd(parkingStreamKey(charge), "1-0", {
				note: "foreign",
			});
			await parked(charge, "2-0");
			const broker = await connectedBroker();

			const outcome = await redriving(broker, charge, { limit: 10 });

			expect({ outcome, parked: await stillParked(charge) }).toEqual({
				outcome: {
					moved: 1,
					skipped: [
						{
							kind: "unreadable",
							position: "1-0",
							error: new InvalidDeadLetterError("fields"),
						},
					],
					last: "2-0",
				},
				parked: ["1-0"],
			});
		});

		it("starts after the listed position it is given", async () => {
			const charge = await redrivable("1-0", "2-0", "3-0");
			const broker = await connectedBroker();

			await redriving(broker, charge, { limit: 1, after: "1-0" });

			expect({
				redriven: await redriven(charge),
				parked: await stillParked(charge),
			}).toEqual({
				redriven: [{ envelope: "frame 2-0" }],
				parked: ["1-0", "3-0"],
			});
		});

		it("rejects as lost when the redrive stream is gone, leaving the page parked", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			const sub = declared.subscriptions[0];
			await inspector.del(redriveStreamKey(sub));
			await parked(sub, "1-0");

			const refusal = await redriving(broker, sub, { limit: 10 });

			expect({
				refusal,
				parked: await stillParked(sub),
				redriven: await redriven(sub),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: TopologyLostError,
					cause: expect.objectContaining({
						message: `${redriveStreamKey(sub)} holds nothing where flume keeps a stream`,
					}),
				}),
				parked: ["1-0"],
				redriven: [],
			});
		});

		it("checks its rules against the subscription's record entries as the server holds them", async () => {
			const charge = chargeOf(uniqueTopic());
			await inspector.set(topicEntryKey(charge.topic), "topic entry");
			await parked(charge, "1-0");
			const broker = await connectedBroker();
			const checked: RedrivenEntries[] = [];

			await redriving(
				broker,
				charge,
				{ limit: 10 },
				{
					...frameMover,
					admit: (entries) => {
						checked.push(entries);
					},
				},
			);

			expect(checked).toEqual([
				{
					topic: { kind: "present", bytes: Buffer.from("topic entry") },
					subscription: { kind: "absent" },
				},
			]);
		});

		it("moves nothing when its rules refuse the entries, rejecting with their refusal", async () => {
			const charge = await redrivable("1-0", "2-0");
			const broker = await connectedBroker();
			const refused = new Error("retired");

			const refusal = await redriving(
				broker,
				charge,
				{ limit: 10 },
				{
					...frameMover,
					admit: () => {
						throw refused;
					},
				},
			);

			expect({
				refusal,
				redriven: await redriven(charge),
				parked: await stillParked(charge),
			}).toEqual({ refusal: refused, redriven: [], parked: ["1-0", "2-0"] });
		});

		it("moves each entry once while brokers on other connections redrive the same parking", async () => {
			const ids = Array.from({ length: 30 }, (_, i) => `${i + 1}-0`);
			const charge = await redrivable(...ids);
			const brokers = await Promise.all([1, 2, 3].map(() => connectedBroker()));

			await Promise.all(
				brokers.map((broker) => redriveUntilEmpty(broker, charge)),
			);

			expect(await redriven(charge)).toEqual(
				expect.arrayContaining(ids.map((id) => ({ envelope: `frame ${id}` }))),
			);
			expect(await inspector.xLen(redriveStreamKey(charge))).toBe(ids.length);
		});

		it("moves the page in one attempt while its subscription reads the redrive stream", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = chargeOf(uniqueTopic());
			const redrive = redriveStreamKey(charge);
			await inspector.xAdd(redrive, "*", {
				[ENVELOPE_FIELD]: "redriven before",
			});
			await inspector.xGroupCreate(redrive, "billing:charge", "0");
			await parked(charge, "1-0");
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			const committing = proxy.stallOn("EXEC");

			const outcome = redriving(broker, charge, { limit: 1 });
			await committing;
			await inspector.xReadGroup(
				"billing:charge",
				"competing",
				{ key: redrive, id: ">" },
				{ COUNT: 1 },
			);
			proxy.resume();
			const retried = proxy.stallOn("EXEC").then(() => "retried");

			expect(await Promise.race([outcome, retried])).toEqual({
				moved: 1,
				skipped: [],
				last: "1-0",
			});
			proxy.resume();
		});

		it("moves the page in one attempt while its subscription parks deliveries", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = await redrivable("1-0");
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			const committing = proxy.stallOn("EXEC");
			const outcome = redriving(broker, charge, { limit: 1 });
			await committing;
			await parked(charge, "2-0");

			proxy.resume();
			const retried = proxy.stallOn("EXEC").then(() => "retried");

			expect(await Promise.race([outcome, retried])).toEqual({
				moved: 1,
				skipped: [],
				last: "1-0",
			});
			proxy.resume();
		});

		it("moves no message the retention sweep expired while its transaction waited", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const charge = await redrivable("1-0");
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			const committing = proxy.stallOn("EXEC");
			const outcome = redriving(broker, charge, { limit: 1 });
			await committing;
			const expired: ParkedExpiry[] = [];
			await (
				await connectedBroker()
			).retention.sweep({
				topic: charge.topic,
				strategy: "window",
				cutoffMs: 0,
				periodMs: 60_000,
				signal: new AbortController().signal,
				counted: () => {},
				parkings: [{ subscription: charge, cutoffMs: 2 }],
				expired: (expiry) => expired.push(expiry),
			});

			proxy.resume();

			expect({
				outcome: await outcome,
				redriven: await redriven(charge),
				expired,
			}).toEqual({
				outcome: { moved: 0, skipped: [], last: undefined },
				redriven: [],
				expired: [expect.objectContaining({ count: 1 })],
			});
		});

		it("rejects as lost when the redrive key holds another type, leaving the page parked", async () => {
			const charge = chargeOf(uniqueTopic());
			await parked(charge, "1-0");
			await inspector.set(redriveStreamKey(charge), "not a stream");
			const broker = await connectedBroker();

			const refusal = await redriving(broker, charge, { limit: 10 });

			expect({ refusal, parked: await stillParked(charge) }).toEqual({
				refusal: expect.objectContaining({
					constructor: TopologyLostError,
					cause: new UnexpectedRedisTypeError({
						key: redriveStreamKey(charge),
						type: "string",
					}),
				}),
				parked: ["1-0"],
			});
		});

		it("rejects as lost when the parking key holds another type, keeping the server's error", async () => {
			const charge = chargeOf(uniqueTopic());
			await inspector.set(parkingStreamKey(charge), "not a stream");
			const broker = await connectedBroker();

			const refusal = await redriving(broker, charge, { limit: 10 });

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyLostError,
					cause: errorReply("WRONGTYPE"),
				}),
			);
		});

		it("refuses an after that is not a stream id", async () => {
			const broker = await connectedBroker();

			const refusal = await redriving(broker, chargeOf(uniqueTopic()), {
				limit: 10,
				after: "next",
			});

			expect(refusal).toEqual(
				new InvalidFlumeConfigurationError({
					field: "parked.after",
					requirement: "a position a listing returned",
				}),
			);
		});

		it("refuses as permission when its user may not read the parking stream, keeping the server's error", async () => {
			await using user = await aclUser(["~*", "&*", "+@all", "-xrange"]);
			const broker = await connectedBroker(flumeInstance(), user.url);

			const refusal = await redriving(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: errorReply("NOPERM"),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await redriving(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});

		it("refuses as disconnected while its transaction connection is down", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const instance = flumeInstance();
			const broker = await connectedBroker(instance, proxy.url);
			proxy.refuseNew();
			const transaction = (await connectionsOf(instance.id)).find(({ name }) =>
				name.endsWith(":transaction"),
			);
			await inspector.sendCommand([
				"CLIENT",
				"KILL",
				"ID",
				String(transaction?.id),
			]);
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await redriving(broker, chargeOf(uniqueTopic()), {
				limit: 10,
			});

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "disconnected",
				}),
			);
		});
	});

	describe("consume", () => {
		it("acknowledges a delivery on the server when it is acked", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			const delivered = Promise.withResolvers<DeliveredMessage>();
			consumers.push(
				await consume(broker, declared.subscriptions[0], async (msg) =>
					delivered.resolve(msg),
				),
			);
			await broker.publish(
				topic,
				new Uint8Array([1]),
				new EventId({ producer: "billing", value: "e-1" }),
			);
			const msg = await delivered.promise;
			const pendingBefore = await pending(topic);

			await msg.ack();

			expect([pendingBefore, await pending(topic)]).toEqual([1, 0]);
		});

		it("acknowledges deliveries settled together in one XACK per batch, with no transaction", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic, 4);
			await new Declarer(broker.topology).declare(declared);
			const delivered: DeliveredMessage[] = [];
			consumers.push(
				await consume(broker, declared.subscriptions[0], async (msg) => {
					delivered.push(msg);
				}),
			);
			await publishEach(broker, topic, ["e-1", "e-2", "e-3", "e-4"]);
			await pollUntil(
				"four deliveries are held",
				() => delivered.length === 4,
				10_000,
				systemClock,
			);
			const [first, ...rest] = delivered.map((msg) => msg.id);

			const commands = await monitored(inspector, async () => {
				await Promise.all(delivered.map((msg) => msg.ack()));
			});

			expect(
				commands
					.filter(({ args }) =>
						["XACK", "MULTI", "EXEC"].includes(args[0] ?? ""),
					)
					.map(({ args }) => args),
			).toEqual([
				["XACK", topicStreamKey(topic), "shipping:label", first],
				["XACK", topicStreamKey(topic), "shipping:label", ...rest],
			]);
			expect(await pending(topic)).toBe(0);
		});

		it("asks for claims and redrives once a second while its topic holds a backlog, and otherwise only for new entries", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker(flumeInstance(new FakeClock()));
			const declared = declaration(topic, 1);
			await new Declarer(broker.topology).declare(declared);
			const [sub] = declared.subscriptions;
			await publishEach(broker, topic, ["e-1", "e-2", "e-3", "e-4"]);
			let acknowledged = 0;

			const commands = await monitored(inspector, async () => {
				consumers.push(
					await consume(broker, sub, async (msg) => {
						await msg.ack();
						acknowledged++;
					}),
				);
				await pollUntil(
					"the backlog is acknowledged",
					() => acknowledged === 4,
					10_000,
					systemClock,
				);
			});

			const redrive = redriveStreamKey(sub);
			expect(
				commands
					.filter(
						({ args }) => args[0] === "XPENDING" || args.includes(redrive),
					)
					.map(({ args }) => [args[0], args.includes(redrive)]),
			).toEqual([
				["XPENDING", true],
				["XPENDING", false],
				["XREADGROUP", true],
			]);
		});

		describe("when its topic removes what every subscription acknowledged", () => {
			async function acknowledgedOnce(
				broker: Broker,
				topic: Topic,
				{
					sweepFailures = [],
					settle = (msg) => msg.ack(),
				}: {
					sweepFailures?: unknown[];
					settle?: (
						msg: DeliveredMessage,
						sub: Subscription,
					) => Promise<unknown>;
				} = {},
			): Promise<void> {
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const delivered = Promise.withResolvers<DeliveredMessage>();
				const prepared = await broker.prepare(
					declared.subscriptions[0],
					{ leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: true },
					async (msg) => delivered.resolve(msg),
				);
				consumers.push(prepared);
				prepared.lifetime.observeSweepFailures((cause) =>
					sweepFailures.push(cause),
				);
				await prepared.activate();
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await settle(await delivered.promise, declared.subscriptions[0]);
			}

			it("removes an acknowledged entry from the topic stream", async () => {
				const topic = uniqueTopic();

				await acknowledgedOnce(await connectedBroker(), topic);

				await pollUntil(
					"the topic stream is empty",
					async () => (await inspector.xLen(topicStreamKey(topic))) === 0,
					5_000,
					systemClock,
				);
			});

			it("removes a parked entry from the topic stream", async () => {
				const topic = uniqueTopic();

				await acknowledgedOnce(await connectedBroker(), topic, {
					settle: (msg, sub) =>
						msg.park(sub.parkingAddress(), new Uint8Array([7]), unbounded),
				});

				await pollUntil(
					"the topic stream is empty",
					async () => (await inspector.xLen(topicStreamKey(topic))) === 0,
					5_000,
					systemClock,
				);
			});

			/** Consumes each subscription on each instance, acknowledging every delivery. */
			async function acknowledgingOnEach(
				instances: readonly Broker[],
				subscriptions: readonly Subscription[],
			): Promise<void> {
				for (const broker of instances)
					for (const subscription of subscriptions) {
						const prepared = await broker.prepare(
							subscription,
							{ leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: true },
							async (msg) => {
								await msg.ack();
							},
						);
						consumers.push(prepared);
						await prepared.activate();
					}
			}

			/** Publishes once from each instance per round, waiting for the round to be trimmed away. */
			async function publishRoundsTrimmedAway(
				instances: readonly Broker[],
				topic: Topic,
				rounds: number,
			): Promise<void> {
				for (let round = 1; round <= rounds; round += 1) {
					for (const [index, broker] of instances.entries())
						await broker.publish(
							topic,
							new Uint8Array([index]),
							new EventId({ producer: "billing", value: `${round}-${index}` }),
						);
					await pollUntil(
						`round ${round} is trimmed away`,
						async () => (await inspector.xLen(topicStreamKey(topic))) === 0,
						5_000,
						systemClock,
					);
				}
			}

			it("runs the trim of a stream at most once a second across every instance", async () => {
				const topic = uniqueTopic();
				const stream = topicStreamKey(topic);
				const declared = declaration(topic);
				const subscriptions = ["label", "invoice"].map(
					(name) =>
						new Subscription({
							topic,
							namespace: "shipping",
							name,
							handler: new RecordingHandler(),
							retry: new RetryPolicy({ maxAttempts: 3 }),
							delivery: DeliveryMode.Competing,
						}),
				);
				const first = await connectedBroker();
				const instances = [
					first,
					...(await Promise.all(
						Array.from({ length: 9 }, () => connectedBroker()),
					)),
				];
				await new Declarer(first.topology).declare({
					topics: declared.topics,
					subscriptions,
				});
				await acknowledgingOnEach(instances, subscriptions);
				const commands = await monitored(inspector, () =>
					publishRoundsTrimmedAway(instances, topic, 3),
				);

				const claims = claimsThatTrimmed(commands, {
					key: acknowledgedTrimKey(topic, stream),
					stream,
				});
				expect(claims.length).toBeGreaterThanOrEqual(2);
				expect(shortestGapMs(claims)).toBeGreaterThanOrEqual(
					ACKNOWLEDGED_TRIM_PERIOD_MS - CLAIM_STAMP_SLACK_MS,
				);
			});

			it("reports a trim the server refused for permission to the consumer's lifetime", async () => {
				await using user = await aclUser(["~*", "&*", "+@all", "-xtrim"]);
				const broker = await connectedBroker(flumeInstance(), user.url);
				const failures: unknown[] = [];

				await acknowledgedOnce(broker, uniqueTopic(), {
					sweepFailures: failures,
				});
				await pollUntil(
					"a trim fails",
					() => failures.length > 0,
					5_000,
					systemClock,
				);

				expect(failures).toEqual([
					expect.objectContaining({
						constructor: SweepRefusedError,
						reason: "permission",
						cause: errorReply("NOPERM"),
					}),
				]);
			});
		});

		describe("when a delivery has idled past its lease", () => {
			async function subscribed(
				topic: Topic,
				slots?: number,
				clock: Clock = systemClock,
			) {
				const broker = await connectedBroker(flumeInstance(clock));
				const declared = declaration(topic, slots);
				await new Declarer(broker.topology).declare(declared);
				return { broker, sub: declared.subscriptions[0] };
			}

			async function abandoned(broker: Broker, topic: Topic): Promise<string> {
				const value = random.id();
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value }),
				);
				const stream = topicStreamKey(topic);
				const reply = await inspector.xReadGroup(
					"shipping:label",
					"competing",
					{ key: stream, id: ">" },
					{ COUNT: 1 },
				);
				const id = reply?.[0]?.messages[0]?.id;
				if (id === undefined) throw new Error("nothing was read to abandon");
				await inspector.xClaimJustId(
					stream,
					"shipping:label",
					"competing",
					0,
					id,
					{
						IDLE: DEFAULT_LEASE_MS,
					},
				);
				return id;
			}

			function collecting(): {
				readonly delivered: DeliveredMessage[];
				readonly deliver: (msg: DeliveredMessage) => Promise<void>;
			} {
				const delivered: DeliveredMessage[] = [];
				return {
					delivered,
					deliver: async (msg) => {
						delivered.push(msg);
					},
				};
			}

			it("claims it as its next attempt before it reads a new entry", async () => {
				const topic = uniqueTopic();
				const { broker, sub } = await subscribed(topic);
				const id = await abandoned(broker, topic);
				await broker.publish(
					topic,
					new Uint8Array([2]),
					new EventId({ producer: "billing", value: "fresh" }),
				);
				const { delivered, deliver } = collecting();

				consumers.push(await consume(broker, sub, deliver));
				await pollUntil(
					"both entries are delivered",
					() => delivered.length === 2,
					10_000,
					systemClock,
				);

				expect(
					delivered.map(({ id, deliveryCount }) => ({ id, deliveryCount })),
				).toEqual([
					{ id, deliveryCount: 2 },
					{ id: expect.not.stringMatching(id), deliveryCount: 1 },
				]);
			});

			it("claims every such delivery before it reads a new entry, however few its slots", async () => {
				const topic = uniqueTopic();
				const { broker, sub } = await subscribed(topic, 1, new FakeClock());
				const claimable = [
					await abandoned(broker, topic),
					await abandoned(broker, topic),
				];
				await publishEach(broker, topic, ["fresh-1", "fresh-2"]);
				const delivered: string[] = [];

				consumers.push(
					await consume(broker, sub, async (msg) => {
						delivered.push(msg.id);
					}),
				);
				await pollUntil(
					"every entry is delivered",
					() => delivered.length === 4,
					10_000,
					systemClock,
				);

				expect(delivered.slice(0, 2)).toEqual(claimable);
			});

			it("claims it ahead of a backlog once a second has passed since it last asked", async () => {
				const topic = uniqueTopic();
				const clock = new FakeClock();
				const { broker, sub } = await subscribed(topic, 1, clock);
				await publishEach(broker, topic, ["held"]);
				const delivered: string[] = [];
				const release = Promise.withResolvers<void>();
				consumers.push(
					await consume(broker, sub, async (msg) => {
						delivered.push(msg.id);
						await release.promise;
					}),
				);
				await pollUntil(
					"the first entry is held",
					() => delivered.length === 1,
					10_000,
					systemClock,
				);
				const claimable = await abandoned(broker, topic);
				await publishEach(broker, topic, ["fresh"]);

				clock.advance(REDELIVERY_CHECK_PERIOD_MS);
				release.resolve();
				await pollUntil(
					"every entry is delivered",
					() => delivered.length === 3,
					10_000,
					systemClock,
				);

				expect(delivered[1]).toBe(claimable);
			});

			it("claims it within a second or so when its topic holds no new entry", async () => {
				const topic = uniqueTopic();
				const { broker, sub } = await subscribed(topic, 1);
				await publishEach(broker, topic, ["held"]);
				const delivered: string[] = [];
				const release = Promise.withResolvers<void>();
				consumers.push(
					await consume(broker, sub, async (msg) => {
						delivered.push(msg.id);
						await release.promise;
					}),
				);
				await pollUntil(
					"the first entry is held",
					() => delivered.length === 1,
					10_000,
					systemClock,
				);
				const claimable = await abandoned(broker, topic);

				release.resolve();
				await pollUntil(
					"it is claimed well before a blocking read ends",
					() => delivered.length === 2,
					READ_BLOCK_MS - 1_000,
					systemClock,
				);

				expect(delivered[1]).toBe(claimable);
			});

			it("lists only entries idle past the lease, no more than its free slots", async () => {
				const topic = uniqueTopic();
				const { broker, sub } = await subscribed(topic, 1);
				await abandoned(broker, topic);
				await abandoned(broker, topic);
				const { delivered, deliver } = collecting();

				const commands = await monitored(inspector, async () => {
					consumers.push(await consume(broker, sub, deliver));
					await pollUntil(
						"a claimed entry is delivered",
						() => delivered.length > 0,
						10_000,
						systemClock,
					);
				});

				expect(
					commands.find(
						({ args }) =>
							args[0] === "XPENDING" && args[1] === topicStreamKey(topic),
					)?.args,
				).toEqual([
					"XPENDING",
					topicStreamKey(topic),
					"shipping:label",
					"IDLE",
					String(DEFAULT_LEASE_MS),
					"-",
					"+",
					"1",
				]);
			});

			it("claims on the reading connection and acknowledges on the control connection", async () => {
				const topic = uniqueTopic();
				const instance = flumeInstance();
				const broker = await connectedBroker(instance);
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				await abandoned(broker, topic);
				const acknowledged = Promise.withResolvers<void>();

				const commands = await monitored(inspector, async () => {
					consumers.push(
						await consume(broker, declared.subscriptions[0], async (msg) => {
							await msg.ack();
							acknowledged.resolve();
						}),
					);
					await acknowledged.promise;
				});

				const reader = `flume:${instance.id}:read:${topic.name}:shipping:label`;
				expect({
					listings: connectionsRunning(commands, "XPENDING"),
					claims: connectionsRunning(commands, "XCLAIM"),
					acknowledgements: connectionsRunning(commands, "XACK"),
				}).toEqual({
					listings: [reader],
					claims: [reader],
					acknowledgements: [`flume:${instance.id}:control`],
				});
			});

			it("drops a trimmed entry from the pending list without delivering it", async () => {
				const topic = uniqueTopic();
				const { broker, sub } = await subscribed(topic);
				const id = await abandoned(broker, topic);
				await inspector.xDel(topicStreamKey(topic), id);
				const { delivered, deliver } = collecting();

				consumers.push(await consume(broker, sub, deliver));
				await pollUntil(
					"the pending list empties",
					async () => (await pending(topic)) === 0,
					10_000,
					systemClock,
				);

				expect(delivered).toEqual([]);
			});

			/** Starts an instance per restart, has it consume one delivery, and closes it. */
			async function deliverOnFreshInstances(
				topic: Topic,
				sub: Subscription,
				restarts: number,
			): Promise<void> {
				for (let restart = 0; restart < restarts; restart++) {
					const broker = await connectedBroker();
					const delivered = Promise.withResolvers<void>();
					const consumer = await consume(broker, sub, async (msg) => {
						await msg.ack();
						delivered.resolve();
					});
					await broker.publish(
						topic,
						new Uint8Array([restart]),
						new EventId({ producer: "billing", value: `e-${restart}` }),
					);
					await delivered.promise;
					await consumer.stop();
					await broker.close(new AbortController().signal);
				}
			}

			it("keeps one consumer in its group across ten instance restarts", async () => {
				const topic = uniqueTopic();
				const { sub } = await subscribed(topic);

				await deliverOnFreshInstances(topic, sub, 10);

				const members = await inspector.xInfoConsumers(
					topicStreamKey(topic),
					"shipping:label",
				);
				expect(members.map(({ name }) => name)).toEqual(["competing"]);
			});

			describe("when another instance may hold it", () => {
				const OTHER_CLAIM_IDLE_MS = 1_000;

				async function claimed(through?: FaultProxy) {
					const topic = uniqueTopic();
					const broker = await connectedBroker(flumeInstance(), through?.url);
					const declared = declaration(topic);
					await new Declarer(broker.topology).declare(declared);
					const id = await abandoned(broker, topic);
					const { delivered, deliver } = collecting();
					const claiming = through?.stallOn("XCLAIM");
					consumers.push(
						await consume(broker, declared.subscriptions[0], deliver),
					);
					return { id, stream: topicStreamKey(topic), delivered, claiming };
				}

				async function claimedOnce(delivered: DeliveredMessage[]) {
					await pollUntil(
						"the entry is claimed",
						() => delivered.length === 1,
						10_000,
						systemClock,
					);
					return delivered[0];
				}

				interface PendingEntry {
					readonly stream: string;
					readonly id: string;
				}

				function claimElsewhere({ stream, id }: PendingEntry) {
					return inspector.xClaim(
						stream,
						"shipping:label",
						"competing",
						0,
						id,
						{ IDLE: OTHER_CLAIM_IDLE_MS },
					);
				}

				function handBackStale({ stream, id }: PendingEntry) {
					return inspector.xClaimJustId(
						stream,
						"shipping:label",
						"competing",
						0,
						id,
						{ IDLE: DEFAULT_LEASE_MS },
					);
				}

				async function idleMs({ stream, id }: PendingEntry) {
					const [entry] = await inspector.xPendingRange(
						stream,
						"shipping:label",
						id,
						id,
						1,
					);
					return entry?.millisecondsSinceLastDelivery;
				}

				it("finds a delivery it alone claimed held", async () => {
					const { delivered } = await claimed();
					const msg = await claimedOnce(delivered);

					const holds = [await msg.extend(), await msg.nack()];

					expect(holds).toEqual(["held", "held"]);
				});

				it("finds a delivery another instance claimed fenced, and leaves that claim in place", async () => {
					const { id, stream, delivered } = await claimed();
					const msg = await claimedOnce(delivered);
					await claimElsewhere({ stream, id });

					const holds = [await msg.extend(), await msg.nack()];

					expect(holds).toEqual(["fenced", "fenced"]);
					const idle = await idleMs({ stream, id });
					expect(idle).toBeGreaterThanOrEqual(OTHER_CLAIM_IDLE_MS);
					expect(idle).toBeLessThan(DEFAULT_LEASE_MS);
				});

				it("finds a delivery fenced once its entry left the pending list", async () => {
					const { id, stream, delivered } = await claimed();
					const msg = await claimedOnce(delivered);
					await inspector.xAck(stream, "shipping:label", id);

					expect(await msg.extend()).toBe("fenced");
				});

				it("counts its claim from its listing, so a claim by another instance between the two fences it from the start", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { id, stream, delivered, claiming } = await claimed(proxy);
					await claiming;
					await claimElsewhere({ stream, id });
					await handBackStale({ stream, id });

					proxy.resume();
					const msg = await claimedOnce(delivered);

					expect(msg.deliveryCount).toBe(2);
					expect(await msg.extend()).toBe("fenced");
				});

				it("delivers again what a stale hand-back released, and fences the holder it released it from", async () => {
					const { id, stream, delivered } = await claimed();
					const first = await claimedOnce(delivered);

					await handBackStale({ stream, id });
					await pollUntil(
						"the released entry is claimed again",
						() => delivered.length === 2,
						10_000,
						systemClock,
					);

					expect(delivered.map(({ deliveryCount }) => deliveryCount)).toEqual([
						2, 3,
					]);
					expect(await first.extend()).toBe("fenced");
				});
			});
		});

		describe("when it hands a delivery back", () => {
			async function held(): Promise<{ topic: Topic; msg: DeliveredMessage }> {
				const topic = uniqueTopic();
				const broker = await connectedBroker();
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const delivered = Promise.withResolvers<DeliveredMessage>();
				const consumer = await consume(
					broker,
					declared.subscriptions[0],
					async (msg) => delivered.resolve(msg),
				);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				const msg = await delivered.promise;
				await consumer.stop();
				return { topic, msg };
			}

			async function pendingEntry(topic: Topic, id: string) {
				const [entry] = await inspector.xPendingRange(
					topicStreamKey(topic),
					"shipping:label",
					id,
					id,
					1,
				);
				return entry;
			}

			it.each([
				{
					delayMs: undefined,
					idleFromMs: DEFAULT_LEASE_MS,
					idleBelowMs: DEFAULT_LEASE_MS + 1_000,
				},
				{
					delayMs: 1_000,
					idleFromMs: DEFAULT_LEASE_MS - 1_000,
					idleBelowMs: DEFAULT_LEASE_MS,
				},
				{ delayMs: DEFAULT_LEASE_MS * 2, idleFromMs: 0, idleBelowMs: 1_000 },
			])(
				"leaves it claimable after a delay of $delayMs ms, capped at the lease, with its count kept",
				async ({ delayMs, idleFromMs, idleBelowMs }) => {
					const { topic, msg } = await held();

					await msg.nack(delayMs);

					const entry = await pendingEntry(topic, msg.id);
					expect(entry?.deliveriesCounter).toBe(1);
					expect(entry?.millisecondsSinceLastDelivery).toBeGreaterThanOrEqual(
						idleFromMs,
					);
					expect(entry?.millisecondsSinceLastDelivery).toBeLessThan(
						idleBelowMs,
					);
				},
			);
		});

		describe("when it parks a delivery", () => {
			const FRAME = new Uint8Array([0xff, 0xfe, 7]);

			async function held(
				instance: FlumeInstance = flumeInstance(),
				url = brokerUrl(),
			) {
				const topic = uniqueTopic();
				const broker = await connectedBroker(instance, url);
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const sub = declared.subscriptions[0];
				const delivered = Promise.withResolvers<DeliveredMessage>();
				const consumer = await consume(broker, sub, async (msg) =>
					delivered.resolve(msg),
				);
				consumers.push(consumer);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				return {
					topic,
					broker,
					consumer,
					msg: await delivered.promise,
					subscription: sub,
					destination: sub.parkingAddress(),
					parking: parkingStreamKey(sub),
				};
			}

			async function parkedFrames(parking: string) {
				const entries = await inspector
					.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
					.xRange(parking, "-", "+");
				return (entries ?? []).map(({ message }) => message);
			}

			async function pendingEntry(topic: Topic, id: string) {
				const listed = await inspector.xPendingRange(
					topicStreamKey(topic),
					"shipping:label",
					id,
					id,
					1,
				);
				return listed.at(0);
			}

			it("stores its dead letter in the subscription's parking stream and acknowledges it, together", async () => {
				const { topic, msg, destination, parking } = await held();

				const hold = await msg.park(destination, FRAME, unbounded);

				expect({
					hold,
					parked: await parkedFrames(parking),
					pending: await pendingEntry(topic, msg.id),
				}).toEqual({
					hold: "held",
					parked: [{ "dead-letter": Buffer.from(FRAME) }],
					pending: undefined,
				});
			});

			describe("when another holder claimed it since", () => {
				it("reports it fenced and stores nothing", async () => {
					const { topic, msg, destination, parking } = await held();
					await inspector.xClaim(
						topicStreamKey(topic),
						"shipping:label",
						"other",
						0,
						[msg.id],
					);

					const hold = await msg.park(destination, FRAME, unbounded);

					expect([
						hold,
						await parkedFrames(parking),
						(await pendingEntry(topic, msg.id))?.deliveriesCounter,
					]).toEqual(["fenced", [], 2]);
				});
			});

			describe("when its parking stream was deleted", () => {
				it("stores nothing, leaves it pending and ends the subscription as lost", async () => {
					const { topic, consumer, msg, destination, parking } = await held();
					await inspector.del(parking);

					const parked = await msg
						.park(destination, FRAME, unbounded)
						.catch((e) => e);

					expect([
						parked,
						await inspector.exists(parking),
						(await pendingEntry(topic, msg.id))?.deliveriesCounter,
						await consumer.lifetime.terminal,
					]).toEqual([
						expect.any(TopologyLostError),
						0,
						1,
						expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
					]);
				});
			});

			describe("when its parking key holds something other than a stream", () => {
				it("stores nothing, leaves it pending and ends the subscription as lost", async () => {
					const { topic, consumer, msg, destination, parking } = await held();
					await inspector.del(parking);
					await inspector.set(parking, "not a stream");

					const parked = await msg
						.park(destination, FRAME, unbounded)
						.catch((e) => e);

					expect([
						parked,
						await inspector.get(parking),
						(await pendingEntry(topic, msg.id))?.deliveriesCounter,
						await consumer.lifetime.terminal,
					]).toEqual([
						expect.any(TopologyLostError),
						"not a stream",
						1,
						expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
					]);
				});
			});

			async function heldElsewhere(sub: Subscription) {
				const delivered = Promise.withResolvers<DeliveredMessage>();
				consumers.push(
					await consume(await connectedBroker(), sub, async (msg) =>
						delivered.resolve(msg),
					),
				);
				return delivered.promise;
			}

			describe.each([
				{
					other: "another delivery of its stream",
					key: (sub: Subscription) => topicStreamKey(sub.topic),
					id: () => "*",
				},
				{
					other: "a delivery with its id on the redrive stream",
					key: redriveStreamKey,
					id: (msg: DeliveredMessage) => msg.id,
				},
			])("when $other is parked while its transaction waits", ({ key, id }) => {
				it("parks it in that one transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { consumer, msg, subscription, destination } = await held(
						flumeInstance(),
						proxy.url,
					);
					await consumer.stop();
					await inspector.xAdd(key(subscription), id(msg), {
						[ENVELOPE_FIELD]: Buffer.from([9]),
					});
					const other = await heldElsewhere(subscription);
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(destination, FRAME, unbounded);
					await committing;
					await other.park(destination, FRAME, unbounded);

					proxy.resume();
					const retried = proxy.stallOn("EXEC").then(() => "retried");

					expect(await Promise.race([parked, retried])).toBe("held");
					proxy.resume();
				});
			});

			describe("when another holder parks it while its transaction waits", () => {
				it("reports it fenced and stores one dead letter", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { topic, msg, subscription, destination, parking } = await held(
						flumeInstance(),
						proxy.url,
					);
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(destination, FRAME, unbounded);
					await committing;
					await inspector.xClaim(
						topicStreamKey(topic),
						"shipping:label",
						"paused",
						0,
						[msg.id],
						{ IDLE: DEFAULT_LEASE_MS },
					);
					const claimed = await heldElsewhere(subscription);
					await claimed.park(destination, new Uint8Array([1, 2, 3]), unbounded);

					proxy.resume();

					expect([await parked, await parkedFrames(parking)]).toEqual([
						"fenced",
						[{ "dead-letter": Buffer.from([1, 2, 3]) }],
					]);
				});
			});

			describe("when its parking stream is deleted while its transaction waits", () => {
				it("stores its dead letter in a new parking stream", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { topic, msg, destination, parking } = await held(
						flumeInstance(),
						proxy.url,
					);
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(destination, FRAME, unbounded);
					await committing;
					await inspector.del(parking);

					proxy.resume();

					expect({
						hold: await parked,
						parked: await parkedFrames(parking),
						pending: await pendingEntry(topic, msg.id),
					}).toEqual({
						hold: "held",
						parked: [{ "dead-letter": Buffer.from(FRAME) }],
						pending: undefined,
					});
				});
			});

			describe("when the connection drops between its watch and its transaction", () => {
				it("parks it once the connection is back", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { broker, topic, msg, destination, parking } = await held(
						flumeInstance(),
						proxy.url,
					);
					const watching = proxy.stallOn("\r\nTYPE\r\n");
					const interrupted = rejectionOf(
						msg.park(destination, FRAME, unbounded),
					);
					await watching;
					proxy.sever();
					proxy.resume();
					await interrupted;
					await pollUntil(
						"the broker reads connected",
						() => broker.connected,
						5_000,
						systemClock,
					);

					const hold = await msg.park(destination, FRAME, unbounded);

					expect({
						hold,
						parked: await parkedFrames(parking),
						pending: await pendingEntry(topic, msg.id),
					}).toEqual({
						hold: "held",
						parked: [{ "dead-letter": Buffer.from(FRAME) }],
						pending: undefined,
					});
				});
			});

			describe("when one lease passes while its transaction runs", () => {
				it("reports the outcome of its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { topic, msg, destination } = await held(
						flumeInstance(clock),
						proxy.url,
					);
					const committing = proxy.stallOn("EXEC");
					const parked = msg.park(destination, FRAME, unbounded);
					await committing;

					clock.advance(DEFAULT_LEASE_MS);
					proxy.resume();

					expect({
						hold: await parked,
						pending: await pendingEntry(topic, msg.id),
					}).toEqual({ hold: "held", pending: undefined });
				});
			});

			describe("when it waits for the transaction connection", () => {
				it("fails once it has waited one lease, and never runs its transaction", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const clock = new FakeClock();
					const { broker, topic, msg, destination, parking } = await held(
						flumeInstance(clock),
						proxy.url,
					);
					const occupied = { kind: "topic", topic: uniqueTopic() } as const;
					const occupying = proxy.stallOn(topicEntryKey(occupied.topic));
					const released = broker.topology.replaceEntry(occupied, {
						current: FRAME,
						next: FRAME,
					});
					await occupying;
					const parked = msg
						.park(destination, FRAME, unbounded)
						.catch((e) => e);

					clock.advance(DEFAULT_LEASE_MS);
					const outcome = await parked;
					proxy.resume();
					await released;
					await broker.topology.replaceEntry(occupied, {
						current: FRAME,
						next: FRAME,
					});

					expect([
						outcome,
						await parkedFrames(parking),
						(await pendingEntry(topic, msg.id))?.deliveriesCounter,
					]).toEqual([new ParkWaitExceededError(DEFAULT_LEASE_MS), [], 1]);
				});

				it("goes before the retry of a redrive whose transaction another redrive voided", async () => {
					using proxy = await FaultProxy.start(brokerUrl());
					const { broker, msg, subscription, destination, parking } =
						await held(flumeInstance(), proxy.url);
					await inspector.xAdd(parking, "*", { [DEAD_LETTER_FIELD]: "first" });
					const committing = proxy.stallOn("EXEC");
					const redriving = broker.parking.redrive(
						subscription,
						{ limit: 10 },
						frameMover,
						new AbortController().signal,
					);
					await committing;
					await inspector.xAdd(parking, "*", { [DEAD_LETTER_FIELD]: "second" });
					await (
						await connectedBroker()
					).parking.redrive(
						subscription,
						{ limit: 1 },
						frameMover,
						new AbortController().signal,
					);
					const parked = msg.park(destination, FRAME, unbounded);

					proxy.resume();

					expect({
						hold: await parked,
						moved: (await redriving).moved,
					}).toEqual({ hold: "held", moved: 2 });
				});
			});
		});

		describe("when its redrive stream holds an entry", () => {
			async function redriven(slots?: number) {
				const topic = uniqueTopic();
				const broker = await connectedBroker();
				const declared = declaration(topic, slots);
				await new Declarer(broker.topology).declare(declared);
				const sub = declared.subscriptions[0];
				const redrive = redriveStreamKey(sub);
				const id = await inspector.xAdd(redrive, "*", {
					envelope: Buffer.from([9]),
				});
				return { topic, broker, sub, redrive, id };
			}

			async function redrivePending(redrive: string): Promise<number> {
				return (await inspector.xPending(redrive, "shipping:label")).pending;
			}

			it("delivers it as a first attempt and acknowledges it on the redrive stream", async () => {
				const { broker, sub, redrive, id } = await redriven();
				const delivered = Promise.withResolvers<DeliveredMessage>();
				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);
				const msg = await delivered.promise;
				const pendingBefore = await redrivePending(redrive);

				await msg.ack();

				expect({
					id: msg.id,
					deliveryCount: msg.deliveryCount,
					body: msg.body,
					pending: [pendingBefore, await redrivePending(redrive)],
				}).toEqual({
					id,
					deliveryCount: 1,
					body: new Uint8Array([9]),
					pending: [1, 0],
				});
			});

			it("removes it from the redrive stream once acknowledged", async () => {
				const { broker, sub, redrive } = await redriven();
				const delivered = Promise.withResolvers<DeliveredMessage>();
				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);

				await (await delivered.promise).ack();

				await pollUntil(
					"the redrive stream is empty",
					async () => (await inspector.xLen(redrive)) === 0,
					5_000,
					systemClock,
				);
			});

			it("delivers it before an entry the topic stream holds", async () => {
				const { topic, broker, sub } = await redriven(1);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				const delivered: Bytes[] = [];

				consumers.push(
					await consume(broker, sub, async (msg) => {
						delivered.push(msg.body);
						await msg.ack();
					}),
				);
				await pollUntil(
					"both entries are delivered",
					() => delivered.length === 2,
					10_000,
					systemClock,
				);

				expect(delivered).toEqual([new Uint8Array([9]), new Uint8Array([1])]);
			});

			it("reads it without blocking, then blocks on the topic stream for the slots left", async () => {
				const { topic, broker, sub, redrive } = await redriven(4);
				const delivered = Promise.withResolvers<void>();

				const commands = await monitored(inspector, async () => {
					consumers.push(
						await consume(broker, sub, async () => delivered.resolve()),
					);
					await delivered.promise;
					await pollUntil(
						"the topic read blocks",
						async () =>
							(await inspector.clientList()).some(
								({ name, flags }) =>
									name.includes(`:read:${topic.name}:`) && flags.includes("b"),
							),
						10_000,
						systemClock,
					);
				});

				expect(
					commands
						.filter(({ args }) => args[0] === "XREADGROUP")
						.slice(0, 2)
						.map(({ args }) => args),
				).toEqual([
					[
						"XREADGROUP",
						"GROUP",
						"shipping:label",
						"competing",
						"COUNT",
						"4",
						"STREAMS",
						redrive,
						">",
					],
					[
						"XREADGROUP",
						"GROUP",
						"shipping:label",
						"competing",
						"COUNT",
						"3",
						"BLOCK",
						"5000",
						"STREAMS",
						topicStreamKey(topic),
						">",
					],
				]);
			});

			it("claims it as its next attempt once it idled past its lease", async () => {
				const { broker, sub, redrive, id } = await redriven();
				await inspector.xReadGroup(
					"shipping:label",
					"competing",
					{ key: redrive, id: ">" },
					{ COUNT: 1 },
				);
				await inspector.xClaimJustId(
					redrive,
					"shipping:label",
					"competing",
					0,
					id,
					{ IDLE: DEFAULT_LEASE_MS },
				);
				const delivered = Promise.withResolvers<DeliveredMessage>();

				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);
				const msg = await delivered.promise;

				expect([msg.id, msg.deliveryCount]).toEqual([id, 2]);
			});

			/** Reads the stream's next entry as the competing consumer and marks it idle for a full lease. */
			async function readAndLeaveIdle(stream: string): Promise<void> {
				const reply = await inspector.xReadGroup(
					"shipping:label",
					"competing",
					{ key: stream, id: ">" },
					{ COUNT: 1 },
				);
				const read = reply?.[0]?.messages[0]?.id;
				if (read === undefined) throw new Error(`nothing read on ${stream}`);
				await inspector.xClaimJustId(
					stream,
					"shipping:label",
					"competing",
					0,
					read,
					{ IDLE: DEFAULT_LEASE_MS },
				);
			}

			it("claims it before an entry idle on the topic stream", async () => {
				const { topic, broker, sub } = await redriven(1);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await readAndLeaveIdle(redriveStreamKey(sub));
				await readAndLeaveIdle(topicStreamKey(topic));
				const delivered = Promise.withResolvers<DeliveredMessage>();

				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);

				expect((await delivered.promise).body).toEqual(new Uint8Array([9]));
			});

			it("hands it back on the redrive stream with its count kept", async () => {
				const { broker, sub, redrive, id } = await redriven();
				const delivered = Promise.withResolvers<DeliveredMessage>();
				const consumer = await consume(broker, sub, async (msg) =>
					delivered.resolve(msg),
				);
				const msg = await delivered.promise;
				await consumer.stop();

				await msg.nack();

				const [entry] = await inspector.xPendingRange(
					redrive,
					"shipping:label",
					id,
					id,
					1,
				);
				expect(entry?.deliveriesCounter).toBe(1);
				expect(entry?.millisecondsSinceLastDelivery).toBeGreaterThanOrEqual(
					DEFAULT_LEASE_MS,
				);
			});

			it("parks it in the subscription's parking stream and acknowledges it on the redrive stream, together", async () => {
				const { broker, sub, redrive } = await redriven();
				const delivered = Promise.withResolvers<DeliveredMessage>();
				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);
				const msg = await delivered.promise;

				const hold = await msg.park(
					sub.parkingAddress(),
					new Uint8Array([7]),
					unbounded,
				);

				expect({
					hold,
					parked: await inspector.xLen(parkingStreamKey(sub)),
					pending: await redrivePending(redrive),
				}).toEqual({ hold: "held", parked: 1, pending: 0 });
			});
		});

		describe("when it stops while its read waits on the server", () => {
			async function waitingThrough(url: string) {
				const topic = uniqueTopic();
				const instance = flumeInstance();
				const probe = new RecordingBrokerProbe();
				const broker = redisBroker({ url, probe })(instance);
				brokers.push(broker);
				await broker.connect(new AbortController().signal);
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const consumer = await consume(
					broker,
					declared.subscriptions[0],
					async () => {},
				);
				consumers.push(consumer);
				await readWaits(instance);

				return { topic, instance, probe, consumer };
			}

			async function waitingReaders(
				instance: FlumeInstance,
			): Promise<number[]> {
				const clients = await inspector.clientList();
				return clients
					.filter(
						({ name, flags }) =>
							name.startsWith(`flume:${instance.id}:read:`) &&
							flags.includes("b"),
					)
					.map(({ id }) => id);
			}

			function readWaits(
				instance: FlumeInstance,
				apartFrom: readonly number[] = [],
			): Promise<void> {
				return pollUntil(
					"a read waits on the server",
					async () =>
						(await waitingReaders(instance)).some(
							(id) => !apartFrom.includes(id),
						),
					15_000,
					systemClock,
				);
			}

			function isRead({ args }: MonitoredCommand): boolean {
				return /^(client id|xautoclaim|xreadgroup)/i.test(args.join(" "));
			}

			function dialFailed(probe: RecordingBrokerProbe): Promise<void> {
				return pollUntil(
					"a dial fails",
					() => probe.dialFailedCauses.length > 0,
					5_000,
					systemClock,
				);
			}

			function added(topic: Topic): Promise<unknown> {
				return inspector.xAdd(`flume:{${topic.name}}:stream`, "*", {
					late: "1",
				});
			}

			it("leaves no entry added afterwards pending on the stopped read", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, consumer } = await waitingThrough(proxy.url);
				proxy.lingerUpstreams();

				await consumer.stop();
				await added(topic);

				expect(await pending(topic)).toBe(0);
			});

			it("reports the server's refusal to end the waiting read", async () => {
				await using user = await aclUser([
					"~*",
					"&*",
					"+@all",
					"-client|unblock",
				]);
				const { consumer } = await waitingThrough(user.url);
				const failures: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => failures.push(cause));

				await consumer.stop();

				expect(failures).toEqual([errorReply("NOPERM")]);
			});

			it("asks the server to end no read once its reading connection is lost", async () => {
				await using user = await aclUser([
					"~*",
					"&*",
					"+@all",
					"-client|unblock",
				]);
				using proxy = await FaultProxy.start(brokerUrl());
				const { instance, consumer } = await waitingThrough(
					asUser(user.name, proxy.url),
				);
				const refusals: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => refusals.push(cause));
				const [reader = 0] = await waitingReaders(instance);
				proxy.holdNew();
				await inspector.clientKill({ filter: "ID", id: reader });
				await pollUntil(
					"the reading connection is dialled again",
					() => proxy.connectionsHeld > 0,
					5_000,
					systemClock,
				);

				await consumer.stop();

				expect(refusals).toEqual([]);
			});

			it("ends the read of a connection it reopened", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, instance, consumer } = await waitingThrough(proxy.url);
				const first = await waitingReaders(instance);
				proxy.sever();
				await readWaits(instance, first);
				proxy.lingerUpstreams();

				await consumer.stop();
				await added(topic);

				expect(await pending(topic)).toBe(0);
			});

			it("reads nothing on a connection it reopened until the server has said it takes writes", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { instance } = await waitingThrough(proxy.url);
				const [first = 0] = await waitingReaders(instance);

				const commands = await monitored(inspector, async () => {
					const unanswered = proxy.dropRepliesAfter("\r\nINFO\r\n");
					await inspector.clientKill({ filter: "ID", id: first });
					await unanswered;
				});

				expect(commands.filter(isRead)).toEqual([]);
			});

			it("ends the read of a connection it reopened after a dial found a read-only replica", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, instance, probe, consumer } = await waitingThrough(
					proxy.url,
				);
				const [first = 0] = await waitingReaders(instance);
				await using fault = await faults.replicaOfMissingPrimary();
				await inspector.clientKill({ filter: "ID", id: first });
				await dialFailed(probe);
				await fault.end();
				await readWaits(instance, [first]);
				proxy.lingerUpstreams();

				await consumer.stop();
				await added(topic);

				expect(await pending(topic)).toBe(0);
			});
		});

		describe("when the connection fails", () => {
			async function subscribedThrough(proxy: FaultProxy) {
				const topic = uniqueTopic();
				const probe = new RecordingBrokerProbe();
				const broker = redisBroker({ url: proxy.url, probe })(flumeInstance());
				brokers.push(broker);
				await broker.connect(new AbortController().signal);
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const delivered = Promise.withResolvers<DeliveredMessage>();
				const consumer = await consume(
					broker,
					declared.subscriptions[0],
					async (msg) => delivered.resolve(msg),
				);
				consumers.push(consumer);

				return {
					consumer,
					delivered: delivered.promise,
					disconnected: () => probe.connectionEvents.includes("disconnected"),
					async publishOnceConnected() {
						await pollUntil(
							"the broker reconnects",
							() => broker.connected,
							15_000,
							systemClock,
						);
						await broker.publish(
							topic,
							new Uint8Array([2]),
							new EventId({ producer: "billing", value: "e-2" }),
						);
						return (await delivered.promise).body;
					},
				};
			}

			it("keeps the subscription running while the server is unreachable and delivers again once it returns", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer, disconnected, publishOnceConnected } =
					await subscribedThrough(proxy);
				proxy.refuseNew();
				proxy.sever();
				await pollUntil(
					"the broker reports a disconnect",
					disconnected,
					5_000,
					systemClock,
				);
				const whileUnreachable = consumer.lifetime.state.status;

				proxy.acceptNew();

				expect([
					whileUnreachable,
					await publishOnceConnected(),
					consumer.lifetime.state.status,
				]).toEqual(["running", new Uint8Array([2]), "running"]);
			});

			it("stops a subscription while the server is unreachable", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer, disconnected } = await subscribedThrough(proxy);
				proxy.refuseNew();
				proxy.sever();
				await pollUntil(
					"the broker reports a disconnect",
					disconnected,
					5_000,
					systemClock,
				);

				await consumer.stop();

				expect(consumer.lifetime.state.status).toBe("stopped");
			});

			it("rejects an acknowledgement at once while its connection dials, so nothing queues", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { delivered, publishOnceConnected } =
					await subscribedThrough(proxy);
				await publishOnceConnected();
				const connections = proxy.activeConnections;
				proxy.holdNew();
				proxy.sever();
				await pollUntil(
					"every connection dials",
					() => proxy.connectionsHeld === connections,
					5_000,
					systemClock,
				);

				const rejection = await rejectionOf((await delivered).ack());

				expect(rejection).toEqual(new ClientOfflineError());
			});

			it("delivers again after the connection drops once", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer, disconnected, publishOnceConnected } =
					await subscribedThrough(proxy);

				proxy.sever();
				await pollUntil(
					"the broker reports a disconnect",
					disconnected,
					5_000,
					systemClock,
				);

				expect([
					await publishOnceConnected(),
					consumer.lifetime.state.status,
				]).toEqual([new Uint8Array([2]), "running"]);
			});

			it("delivers again after the connection stops answering", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer, disconnected, publishOnceConnected } =
					await subscribedThrough(proxy);

				proxy.silence();
				await pollUntil(
					"the broker reports a disconnect",
					disconnected,
					20_000,
					systemClock,
				);

				expect([
					await publishOnceConnected(),
					consumer.lifetime.state.status,
				]).toEqual([new Uint8Array([2]), "running"]);
			}, 30_000);
		});
	});

	describe("when the server cannot serve for a while", () => {
		/** A subscription with one slot, held by its delivery, so that it reads again only once told to. */
		async function heldDelivery() {
			const topic = uniqueTopic();
			const instance = createFlumeInstance({
				clock: new SystemClock(),
				random: new FakeRandom(0.5),
			});
			const broker = await connectedBroker(instance);
			const declared = declaration(topic, 1);
			await new Declarer(broker.topology).declare(declared);
			const received: Uint8Array[] = [];
			const release = Promise.withResolvers<void>();
			const consumer = await consume(
				broker,
				declared.subscriptions[0],
				async (msg) => {
					received.push(msg.body);
					await release.promise;
				},
			);
			consumers.push(consumer);
			const failures: unknown[] = [];
			consumer.lifetime.observeReadFailures((cause) => failures.push(cause));
			await publishEach(broker, topic, ["e-1"], () => new Uint8Array([1]));
			await pollUntil(
				"the first delivery arrives",
				() => received.length === 1,
				5_000,
				systemClock,
			);

			return {
				instance,
				broker,
				consumer,
				received,
				failures,
				async failToRead(): Promise<void> {
					release.resolve();
					await pollUntil(
						"a failed read is reported",
						() => failures.length > 0,
						5_000,
						systemClock,
					);
				},
				async receiveAnother(): Promise<void> {
					await publishEach(broker, topic, ["e-2"], () => new Uint8Array([2]));
					await pollUntil(
						"the second delivery arrives",
						() => received.length === 2,
						10_000,
						systemClock,
					);
				},
			};
		}

		it.each([
			{
				situation: "a script keeps it busy",
				start: () => faults.busyScript(),
				reply: "BUSY",
			},
			{
				situation: "it reloads its dataset",
				start: () => faults.slowReload(),
				reply: "LOADING",
			},
		])(
			"keeps the subscription running while $situation, reports each failed read with the server's reply, and delivers again on the same connections once it can",
			async ({ start, reply }) => {
				const { instance, consumer, received, failures, ...reader } =
					await heldDelivery();
				const before = await connectionsOf(instance.id);
				await using fault = await start();
				await reader.failToRead();
				const whileFailing = consumer.lifetime.state.status;

				await fault.end();
				await reader.receiveAnother();

				expect([
					whileFailing,
					received,
					consumer.lifetime.state.status,
					await connectionsOf(instance.id),
					replyCodesOf(failures),
				]).toEqual([
					"running",
					[new Uint8Array([1]), new Uint8Array([2])],
					"running",
					before,
					[reply],
				]);
			},
		);

		it("keeps the subscription running while it is a replica cut off from its primary, and delivers again once it is a primary", async () => {
			const { broker, consumer, received, ...reader } = await heldDelivery();
			await using fault = await faults.replicaOfMissingPrimary();
			await reader.failToRead();
			const whileFailing = consumer.lifetime.state.status;

			await fault.end();
			await pollUntil(
				"the broker is connected to a primary",
				() => broker.connected,
				10_000,
				systemClock,
			);
			await reader.receiveAnother();

			expect([whileFailing, received, consumer.lifetime.state.status]).toEqual([
				"running",
				[new Uint8Array([1]), new Uint8Array([2])],
				"running",
			]);
		});

		it.each([
			{
				situation: "a script keeps it busy",
				start: () => faults.busyScript(),
				reply: "BUSY",
			},
			{
				situation: "it reloads its dataset",
				start: () => faults.slowReload(),
				reply: "LOADING",
			},
			{
				situation: "it is a replica cut off from its primary",
				start: () => faults.replicaOfMissingPrimary(),
				reply: "READONLY",
			},
		])(
			"refuses an emit as unavailable while $situation, keeping the server's reply and storing nothing",
			async ({ start, reply }) => {
				const topic = uniqueTopic();
				const broker = await connectedBroker();
				await new Declarer(broker.topology).declare(declaration(topic));
				const eventId = new EventId({ producer: "billing", value: "e-1" });
				const fault = await start();

				const refusal = await broker
					.publish(topic, new Uint8Array([1]), eventId)
					.then(
						() => "published",
						(error: unknown) => error,
					);

				await fault.end();
				expect({
					refusal,
					stored: await inspector.xLen(topicStreamKey(topic)),
				}).toEqual({
					refusal: expect.objectContaining({
						constructor: PublishRefusedError,
						reason: "unavailable",
						eventId,
						cause: errorReply(reply),
					}),
					stored: 0,
				});
			},
		);

		describe("when its connections drop and reconnect into it", () => {
			it.each([
				{
					situation: "a script keeps it busy",
					start: () => faults.busyScript(),
				},
				{
					situation: "it reloads its dataset",
					start: () => faults.slowReload(),
				},
				{
					situation: "it is a replica cut off from its primary",
					start: () => faults.replicaOfMissingPrimary(),
				},
			])(
				"keeps the subscription running while $situation and delivers again on connections of the same names once it can",
				async ({ start }) => {
					using proxy = await FaultProxy.start(brokerUrl());
					const topic = uniqueTopic();
					const instance = flumeInstance();
					const probe = new RecordingBrokerProbe();
					const broker = redisBroker({ url: proxy.url, probe })(instance);
					brokers.push(broker);
					await broker.connect(new AbortController().signal);
					const declared = declaration(topic);
					await new Declarer(broker.topology).declare(declared);
					const delivered = Promise.withResolvers<DeliveredMessage>();
					const consumer = await consume(
						broker,
						declared.subscriptions[0],
						async (msg) => delivered.resolve(msg),
					);
					consumers.push(consumer);
					const before = await connectionNamesOf(instance.id);
					await using fault = await start();
					proxy.sever();
					await pollUntil(
						"the broker reports a disconnect",
						() => probe.connectionEvents.includes("disconnected"),
						5_000,
						systemClock,
					);

					await fault.end();
					await pollUntil(
						"the broker reconnects",
						() => broker.connected,
						15_000,
						systemClock,
					);
					await broker.publish(
						topic,
						new Uint8Array([2]),
						new EventId({ producer: "billing", value: "e-2" }),
					);

					expect([
						(await delivered.promise).body,
						consumer.lifetime.state.status,
						await connectionNamesOf(instance.id),
					]).toEqual([new Uint8Array([2]), "running", before]);
				},
				30_000,
			);
		});

		describe("when a read fails while the connection stays up", () => {
			const openings: (() => void)[] = [];

			afterEach(() => {
				for (const open of openings.splice(0)) open();
			});

			async function heldSubscription(url = brokerUrl()) {
				const clock = new FakeClock();
				const topic = uniqueTopic();
				const broker = await connectedBroker(
					createFlumeInstance({ clock, random: new FakeRandom(0.5) }),
					url,
				);
				const declared = declaration(topic, 1);
				await new Declarer(broker.topology).declare(declared);
				const received: number[] = [];
				let hold = Promise.withResolvers<void>();
				let opened = false;
				const consumer = await consume(
					broker,
					declared.subscriptions[0],
					async (msg) => {
						received.push(msg.body[0]);
						if (!opened) await hold.promise;
					},
				);
				consumers.push(consumer);
				openings.push(() => {
					opened = true;
					hold.resolve();
				});

				return {
					broker,
					clock,
					consumer,
					received,
					async publish(n: number) {
						await broker.publish(
							topic,
							new Uint8Array([n]),
							new EventId({ producer: "billing", value: `e-${n}` }),
						);
					},
					release() {
						const held = hold;
						hold = Promise.withResolvers<void>();
						held.resolve();
					},
					async until(condition: string, met: () => boolean) {
						await pollUntil(condition, met, 5_000, systemClock);
					},
				};
			}

			async function pausedOnBusyServer(url = brokerUrl()) {
				const subscription = await heldSubscription(url);
				await subscription.publish(1);
				await subscription.until(
					"the first delivery arrives",
					() => subscription.received.length === 1,
				);
				const failures: unknown[] = [];
				subscription.consumer.lifetime.observeReadFailures((cause) =>
					failures.push(cause),
				);
				const fault = await faults.busyScript();
				subscription.release();
				await subscription.until(
					"a failed read is reported",
					() => failures.length > 0,
				);
				return { ...subscription, failures, fault };
			}

			it("stops while it pauses", async () => {
				const { consumer, fault } = await pausedOnBusyServer();
				await using _ = fault;

				await consumer.stop();

				expect(consumer.lifetime.state.status).toBe("stopped");
			});

			it("pauses for the first delay again after a successful read ends a run of failures", async () => {
				const subscription = await pausedOnBusyServer();
				const { clock, failures, received } = subscription;
				clock.advance(125);
				await subscription.until(
					"the second failed read pauses",
					() => clock.pendingTimers === 1,
				);
				await subscription.fault.end();
				await subscription.publish(2);
				clock.advance(250);
				await subscription.until(
					"the second delivery arrives",
					() => received.length === 2,
				);
				const failedBefore = failures.length;
				await using _ = await faults.busyScript();
				subscription.release();
				await subscription.until(
					"a failed read is reported again",
					() => failures.length > failedBefore,
				);
				await _.end();
				await subscription.publish(3);

				clock.advance(125);

				await subscription.until(
					"the third delivery arrives",
					() => received.length === 3,
				);
			});

			it("reads again as soon as its reading connection is back instead of waiting out its pause", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const subscription = await pausedOnBusyServer(proxy.url);
				const { broker, consumer, received } = subscription;
				await subscription.fault.end();
				proxy.refuseNew();
				proxy.sever();
				await subscription.until(
					"the broker disconnects",
					() => !broker.connected,
				);

				proxy.acceptNew();

				await subscription.until(
					"the broker reconnects",
					() => broker.connected,
				);
				await subscription.publish(2);
				await subscription.until(
					"the second delivery arrives",
					() => received.length === 2,
				);
				expect(consumer.lifetime.state.status).toBe("running");
			});
		});
	});

	describe("when the server refuses one subscription for good", () => {
		async function twoSubscriptions(url = brokerUrl()) {
			const broker = await connectedBroker(flumeInstance(), url);
			const refused = declaration(uniqueTopic());
			const healthy = declaration(uniqueTopic());
			await new Declarer(broker.topology).declare(refused);
			await new Declarer(broker.topology).declare(healthy);
			const refusedConsumer = await consume(
				broker,
				refused.subscriptions[0],
				(msg) => msg.ack(),
			);
			const delivered = Promise.withResolvers<DeliveredMessage>();
			const healthyConsumer = await consume(
				broker,
				healthy.subscriptions[0],
				async (msg) => {
					await msg.ack();
					delivered.resolve(msg);
				},
			);
			consumers.push(refusedConsumer, healthyConsumer);

			return {
				broker,
				refused: {
					sub: refused.subscriptions[0],
					key: topicStreamKey(refused.subscriptions[0].topic),
					consumer: refusedConsumer,
					publish: () =>
						broker.publish(
							refused.subscriptions[0].topic,
							new Uint8Array([1]),
							new EventId({ producer: "billing", value: "e-1" }),
						),
				},
				healthyKeys: [
					topicStreamKey(healthy.subscriptions[0].topic),
					redriveStreamKey(healthy.subscriptions[0]),
				],
				async healthyReceives() {
					await broker.publish(
						healthy.subscriptions[0].topic,
						new Uint8Array([2]),
						new EventId({ producer: "billing", value: "e-2" }),
					);
					return [
						(await delivered.promise).body,
						healthyConsumer.lifetime.state.status,
					];
				},
			};
		}

		function endedWith(code: string) {
			return expect.objectContaining({
				status: "terminal",
				reason: "failed",
				cause: errorReply(code),
			});
		}

		const lost = expect.objectContaining({
			status: "terminal",
			reason: "lost",
			cause: expect.any(TopologyLostError),
		});

		it("ends only the subscription whose group was deleted, as lost", async () => {
			const { refused, healthyReceives } = await twoSubscriptions();

			await inspector.xGroupDestroy(refused.key, groupName(refused.sub));

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([lost, [new Uint8Array([2]), "running"]]);
		});

		it("ends only the subscription whose redrive group was deleted, as lost", async () => {
			const { refused, healthyReceives } = await twoSubscriptions();

			await inspector.xGroupDestroy(
				redriveStreamKey(refused.sub),
				groupName(refused.sub),
			);

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([lost, [new Uint8Array([2]), "running"]]);
		});

		it("ends only the subscription whose redrive stream was deleted, as lost", async () => {
			const { refused, healthyReceives } = await twoSubscriptions();

			await inspector.del(redriveStreamKey(refused.sub));

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([lost, [new Uint8Array([2]), "running"]]);
		});

		it("ends only the subscription whose topic stream was deleted, as lost", async () => {
			const { refused, healthyReceives } = await twoSubscriptions();

			await inspector.del(refused.key);

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([lost, [new Uint8Array([2]), "running"]]);
		});

		it("ends only the subscription whose stream key holds another type", async () => {
			const { refused, healthyReceives } = await twoSubscriptions();

			await inspector
				.multi()
				.del(refused.key)
				.set(refused.key, "not a stream")
				.exec();

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([endedWith("WRONGTYPE"), [new Uint8Array([2]), "running"]]);
		});

		it("ends only the subscription whose key permission was revoked", async () => {
			await using user = await aclUser(["~*", "&*", "+@all"]);
			const { refused, healthyKeys, healthyReceives } = await twoSubscriptions(
				user.url,
			);

			await inspector.aclSetUser(user.name, [
				"resetkeys",
				...healthyKeys.map((key) => `~${key}`),
			]);

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([endedWith("NOPERM"), [new Uint8Array([2]), "running"]]);
		});

		it("ends only the subscription that may no longer acknowledge", async () => {
			await using user = await aclUser(["~*", "&*", "+@all"]);
			const { refused, healthyKeys, healthyReceives } = await twoSubscriptions(
				user.url,
			);
			await inspector.aclSetUser(user.name, [
				"-xack",
				`(+xack ${healthyKeys.map((key) => `~${key}`).join(" ")})`,
			]);

			await refused.publish();

			expect([
				await refused.consumer.lifetime.terminal,
				await healthyReceives(),
			]).toEqual([endedWith("NOPERM"), [new Uint8Array([2]), "running"]]);
		});
	});

	describe("when the server refuses one of two instances the trim of a topic both use", () => {
		const MAX_AGE_MS = 60_000;
		/** The delay of each sweep under `FakeRandom(0)`: the shortest share of the period, 80%, where the period is a tenth of the age. */
		const ONE_PERIOD_MS = 0.8 * (MAX_AGE_MS / 10);

		function instanceOn(url: string, clock: FakeClock, probe: FakeProbe) {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url }),
				probe,
				clock,
				random: new FakeRandom(0),
			});
			flumes.push(flume);
			return flume;
		}

		async function storedLongAgo(
			stream: string,
			orders: readonly number[],
		): Promise<void> {
			for (const order of orders)
				await inspector.xAdd(stream, `${order}-0`, { envelope: `${order}` });
		}

		async function deniedTrims(user: string): Promise<number> {
			const entries = await inspector.aclLog();
			return entries
				.filter(
					({ username, object }) => username === user && object === "xtrim",
				)
				.reduce((total, { count }) => total + Number(count), 0);
		}

		it("reports the refusal once and trims no more, while the other instance sweeps the topic", async () => {
			await using user = await aclUser(["~*", "&*", "+@all", "-xtrim"]);
			const topic = uniqueTopic();
			const retention = Retention.window({ maxAgeMs: MAX_AGE_MS });
			const refusedClock = new FakeClock();
			const refusedProbe = new FakeProbe();
			const refused = instanceOn(user.url, refusedClock, refusedProbe);
			refused.topic(topic.name, { retention });
			await refused.start();
			const stream = topicStreamKey(topic);
			await storedLongAgo(stream, [1, 2, 3]);
			await inspector.xGroupCreate(stream, "billing:charge", "0");
			refusedClock.advance(ONE_PERIOD_MS);
			await pollUntil(
				"the refused instance reports its sweep refused",
				() => refusedProbe.sweepFailedCalls.length > 0,
				5_000,
				systemClock,
			);

			const sweepingClock = new FakeClock();
			const sweeping = instanceOn(brokerUrl(), sweepingClock, new FakeProbe());
			sweeping.topic(topic.name, { retention });
			await sweeping.start();
			sweepingClock.advance(ONE_PERIOD_MS);
			await pollUntil(
				"the other instance trims the topic",
				async () => (await inspector.xLen(stream)) === 0,
				5_000,
				systemClock,
			);
			await storedLongAgo(stream, [4, 5, 6]);
			refusedClock.advance(ONE_PERIOD_MS);
			await pollUntil(
				"the refused instance reads the totals the other instance counted",
				() => refused.status().gaps.length > 0,
				5_000,
				systemClock,
			);

			expect({
				failures: refusedProbe.sweepFailedCalls.map(({ error }) => error),
				deniedTrims: await deniedTrims(user.name),
			}).toEqual({
				failures: [
					{
						name: "SweepRefusedError",
						message: expect.stringMatching(/^sweep refused: permission /),
						reason: "permission",
						stack: expect.any(String),
					},
				],
				deniedTrims: 1,
			});
		});
	});

	describe("when the server never answers one subscription's reads", () => {
		it("keeps delivering and settling the other subscription's messages", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const held = declaration(uniqueTopic());
			const healthy = declaration(uniqueTopic());
			const heldKey = topicStreamKey(held.subscriptions[0].topic);
			proxy.filterConnections(() =>
				holdRedisRepliesAfter(
					(args) => args[0] === "XREADGROUP" && args.includes(heldKey),
				),
			);
			const instance = flumeInstance();
			const broker = await connectedBroker(instance, proxy.url);
			await new Declarer(broker.topology).declare(held);
			await new Declarer(broker.topology).declare(healthy);
			const heldConsumer = await consume(
				broker,
				held.subscriptions[0],
				async () => {},
			);
			const settled: Uint8Array[] = [];
			const healthyConsumer = await consume(
				broker,
				healthy.subscriptions[0],
				async (msg) => {
					await msg.ack();
					settled.push(msg.body);
				},
			);
			consumers.push(heldConsumer, healthyConsumer);
			const heldReader = readingConnectionName(instance, held.subscriptions[0]);
			await pollUntil(
				"the held subscription's reader connects",
				async () =>
					(await connectionIdsNamed(inspector, heldReader)).length > 0,
				5_000,
				systemClock,
			);
			const [firstReader] = await connectionIdsNamed(inspector, heldReader);
			await pollUntil(
				"the held subscription's reader times out and connects again",
				async () =>
					(await connectionIdsNamed(inspector, heldReader)).some(
						(id) => id !== firstReader,
					),
				READ_SOCKET_TIMEOUT_MS + 5_000,
				systemClock,
			);

			await publishEach(
				broker,
				healthy.subscriptions[0].topic,
				["e-1", "e-2", "e-3"],
				(index) => new Uint8Array([index + 1]),
			);
			await pollUntil(
				"three deliveries settle",
				() => settled.length === 3,
				5_000,
				systemClock,
			);

			expect([
				settled,
				await pending(healthy.subscriptions[0].topic),
				healthyConsumer.lifetime.state.status,
				heldConsumer.lifetime.state.status,
			]).toEqual([
				[new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
				0,
				"running",
				"running",
			]);
		}, 30_000);
	});

	describe("when the server ends a waiting read with an error", () => {
		it("delivers again on the same subscription", async () => {
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await connectedBroker(instance);
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			const delivered = Promise.withResolvers<DeliveredMessage>();
			const consumer = await consume(
				broker,
				declared.subscriptions[0],
				async (msg) => delivered.resolve(msg),
			);
			consumers.push(consumer);
			const reader = await readingConnectionId(instance);
			await pollUntil(
				"the waiting read is unblocked",
				async () => (await inspector.clientUnblock(reader, "ERROR")) === 1,
				5_000,
				systemClock,
			);

			await broker.publish(
				topic,
				new Uint8Array([2]),
				new EventId({ producer: "billing", value: "e-2" }),
			);

			expect([
				(await delivered.promise).body,
				consumer.lifetime.state.status,
			]).toEqual([new Uint8Array([2]), "running"]);
		});
	});

	describe("when the server accepts and never answers", () => {
		it("ends a start at its deadline and closes every connection it opened", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: proxy.url }),
				probe: new FakeProbe(),
			});

			const starting = flume.start({ deadlineMs: 1_000 }).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				1_000,
				systemClock,
			);

			expect(await starting).toEqual(
				expect.objectContaining({
					constructor: DeadlineExceededError,
					operation: "start",
				}),
			);
			await pollUntil(
				"every dialled connection closes",
				() => proxy.connectionsHeld === 0,
				1_000,
				systemClock,
			);
		});
	});

	describe("when the server holds its replies to a declaration call", () => {
		const calls = [
			{
				name: "declare",
				call: (flume: Flume, _topic: Topic, options: RetireOptions) =>
					flume.declare(options),
			},
			{
				name: "retire",
				call: (flume: Flume, topic: Topic, options: RetireOptions) =>
					flume.retire(
						[{ topic: topic.name, subscription: "charge" }],
						options,
					),
			},
		];

		function heldFlume(proxy: FaultProxy, topic: Topic): Flume {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: proxy.url }),
				probe: new FakeProbe(),
			});
			flumes.push(flume);
			flume.topic(topic.name);
			flume.on(topic.name, "charge", new RecordingHandler());
			return flume;
		}

		it.each(calls)(
			"ends a $name at the deadline set for the call and closes every connection it opened",
			async ({ name, call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				const flume = heldFlume(proxy, topic);
				const held = proxy.stallOn(topic.name);

				const ending = call(flume, topic, { deadlineMs: 1_000 }).then(
					() => undefined,
					(error: unknown) => error,
				);
				await held;

				expect(await ending).toEqual(
					expect.objectContaining({
						constructor: DeadlineExceededError,
						operation: name,
						deadlineMs: 1_000,
					}),
				);
				await pollUntil(
					"every connection it opened closes",
					() => proxy.activeConnections === 0,
					1_000,
					systemClock,
				);
			},
		);

		it.each(calls)(
			"ends a $name with the caller's reason when the caller aborts mid-call, and closes every connection it opened",
			async ({ call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				const flume = heldFlume(proxy, topic);
				const held = proxy.stallOn(topic.name);
				const caller = new AbortController();
				const reason = new Error("deploy cancelled");
				const ending = call(flume, topic, { signal: caller.signal }).then(
					() => undefined,
					(error: unknown) => error,
				);
				await held;

				caller.abort(reason);

				expect(await ending).toBe(reason);
				await pollUntil(
					"every connection it opened closes",
					() => proxy.activeConnections === 0,
					1_000,
					systemClock,
				);
			},
		);

		it("ends a start at its deadline and closes every connection it opened", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const flume = heldFlume(proxy, topic);
			const held = proxy.stallOn(topic.name);

			const starting = flume.start({ deadlineMs: 1_000 }).then(
				() => undefined,
				(error: unknown) => error,
			);
			await held;

			expect(await starting).toEqual(
				expect.objectContaining({
					constructor: DeadlineExceededError,
					operation: "start",
				}),
			);
			await pollUntil(
				"every connection it opened closes",
				() => proxy.activeConnections === 0,
				1_000,
				systemClock,
			);
		});
	});

	describe("when the server holds its replies to a parking call", () => {
		const calls = [
			{
				name: "parked",
				call: (flume: Flume, topic: Topic, options: ParkedOptions) =>
					flume.parked(topic.name, "charge", options),
			},
			{
				name: "redrive",
				call: (flume: Flume, topic: Topic, options: ParkedOptions) =>
					flume.redrive(topic.name, "charge", options),
			},
		];

		async function startedFlume(
			url: string,
			register: (flume: Flume) => void = () => {},
			probe = new FakeProbe(),
		): Promise<Flume> {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url }),
				probe,
			});
			flumes.push(flume);
			register(flume);
			await flume.start();
			return flume;
		}

		async function declared(topic: Topic): Promise<void> {
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
				probe: new FakeProbe(),
			});
			flume.topic(topic.name);
			flume.on(topic.name, "charge", new RecordingHandler());
			await flume.declare();
		}

		async function parkedOrders(
			topic: Topic,
			orders: readonly string[],
		): Promise<void> {
			const probe = new FakeProbe();
			const worker = await startedFlume(
				brokerUrl(),
				(flume) => {
					flume.topic(topic.name);
					flume.on(topic.name, "charge", {
						handle: async () => {
							throw new PermanentFailure("the order cannot be charged");
						},
					});
				},
				probe,
			);
			for (const order of orders) await worker.emit(topic.name, order);
			await pollUntil(
				"every order is parked",
				() => probe.parkedCalls.length === orders.length,
				5_000,
				systemClock,
			);
			await worker.stop();
		}

		function orderIn(envelope: Uint8Array): unknown {
			return JSON.parse(
				new TextDecoder().decode(Envelope.parse(envelope).payload),
			);
		}

		async function ordersParked(observer: Flume, topic: Topic) {
			const parked = await observer.parked(topic.name, "charge", {
				limit: 10,
			});
			return parked
				.map((message) =>
					message.kind === "dead-letter" ? orderIn(message.body) : message,
				)
				.sort();
		}

		async function ordersRedriven(topic: Topic) {
			const entries = await inspector
				.withTypeMapping({ [RESP_TYPES.BLOB_STRING]: Buffer })
				.xRange(redriveStreamKey(chargeOf(topic)), "-", "+");
			return (entries ?? [])
				.map(({ message }) => orderIn(message[ENVELOPE_FIELD]))
				.sort();
		}

		it.each(calls)(
			"ends a $name at the deadline set for the call",
			async ({ name, call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				await declared(topic);
				const operator = await startedFlume(proxy.url);
				const held = proxy.stallOn(parkingStreamKey(chargeOf(topic)));

				const ending = call(operator, topic, {
					limit: 10,
					deadlineMs: 1_000,
				}).then(
					() => undefined,
					(error: unknown) => error,
				);
				await held;

				expect(await ending).toEqual(
					expect.objectContaining({
						constructor: DeadlineExceededError,
						operation: name,
						deadlineMs: 1_000,
					}),
				);
			},
		);

		it.each(calls)(
			"ends a $name with the caller's reason when the caller aborts mid-call",
			async ({ call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const topic = uniqueTopic();
				await declared(topic);
				const operator = await startedFlume(proxy.url);
				const held = proxy.stallOn(parkingStreamKey(chargeOf(topic)));
				const caller = new AbortController();
				const reason = new Error("redrive cancelled");
				const ending = call(operator, topic, {
					limit: 10,
					signal: caller.signal,
				}).then(
					() => undefined,
					(error: unknown) => error,
				);
				await held;

				caller.abort(reason);

				expect(await ending).toBe(reason);
			},
		);

		it("leaves each message of a redrive cut after its first batch parked or redriven, and a rerun redrives the rest once each", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			await parkedOrders(topic, ["order-1", "order-2", "order-3"]);
			const observer = await startedFlume(brokerUrl());
			const operator = await startedFlume(proxy.url);
			await operator.redrive(topic.name, "charge", { limit: 1 });
			const held = proxy.stallOn("EXEC");

			const cut = await operator
				.redrive(topic.name, "charge", { limit: 2, deadlineMs: 1_000 })
				.catch((error: unknown) => error);
			await held;
			const afterCut = {
				parked: await ordersParked(observer, topic),
				redriven: await ordersRedriven(topic),
			};
			proxy.refuseNew();
			proxy.sever();
			proxy.resume();
			await pollUntil(
				"the operator reads disconnected",
				() => !operator.status().connected,
				5_000,
				systemClock,
			);
			proxy.acceptNew();
			await pollUntil(
				"the operator reconnects",
				() => operator.status().connected,
				10_000,
				systemClock,
			);
			await operator.redrive(topic.name, "charge", { limit: 2 });

			expect({
				cut,
				afterCut,
				afterRerun: {
					parked: await ordersParked(observer, topic),
					redriven: await ordersRedriven(topic),
				},
			}).toEqual({
				cut: expect.objectContaining({ constructor: DeadlineExceededError }),
				afterCut: { parked: ["order-2", "order-3"], redriven: ["order-1"] },
				afterRerun: {
					parked: [],
					redriven: ["order-1", "order-2", "order-3"],
				},
			});
		});
	});

	describe("when the probe throws", () => {
		it("keeps every connection while it delivers", async () => {
			const topic = uniqueTopic();
			const secondHandled = Promise.withResolvers<void>();
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
				probe: new ThrowingProbe(),
			});
			flumes.push(flume);
			flume.topic(topic.name);
			flume.on(
				topic.name,
				"invoice",
				{
					handle: async ({ payload }) => {
						if (payload === "second") secondHandled.resolve();
					},
				},
				{ slots: 1 },
			);
			await flume.start();
			await pollUntil(
				"the subscription's reading connection opens",
				async () => (await connectionsOf(flume.instanceId)).length === 4,
				1_000,
				systemClock,
			);
			const before = await connectionsOf(flume.instanceId);

			await flume.emit(topic.name, "first");
			await flume.emit(topic.name, "second");
			await secondHandled.promise;

			expect(await connectionsOf(flume.instanceId)).toEqual(before);
		});
	});

	describe("when a handler throws", () => {
		it("keeps every connection while it delivers", async () => {
			const topic = uniqueTopic();
			const secondHandled = Promise.withResolvers<void>();
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
				probe: new FakeProbe(),
			});
			flumes.push(flume);
			flume.topic(topic.name);
			flume.on(
				topic.name,
				"invoice",
				{
					handle: async ({ payload }) => {
						if (payload === "first") throw new Error("handler failed");
						secondHandled.resolve();
					},
				},
				{ slots: 1 },
			);
			await flume.start();
			await pollUntil(
				"the subscription's reading connection opens",
				async () => (await connectionsOf(flume.instanceId)).length === 4,
				1_000,
				systemClock,
			);
			const before = await connectionsOf(flume.instanceId);

			await flume.emit(topic.name, "first");
			await flume.emit(topic.name, "second");
			await secondHandled.promise;

			expect(await connectionsOf(flume.instanceId)).toEqual(before);
		});
	});

	describe("when a park finds its subscription's parking stream gone and its entry a tombstone", () => {
		/** Replaces the subscription's entry with its tombstone and deletes its parking stream, outside flume. */
		async function retireAndDeleteParking(
			charge: SubscriptionAddress,
		): Promise<void> {
			const address = { kind: "subscription", subscription: charge } as const;
			const { topology } = await connectedBroker();
			const stored = await topology.readEntry(address);
			if (stored.kind === "absent") throw new Error("charge has no entry");
			await topology.replaceEntry(address, {
				current: stored.bytes,
				next: TopologyEntry.decode(stored.bytes, address.kind)
					.retire()
					.encode(),
			});
			await inspector.del(parkingStreamKey(charge));
		}

		it("stores nothing and ends the subscription as retired", async () => {
			const topic = uniqueTopic();
			const charge = new SubscriptionAddress({
				topic,
				namespace: "billing",
				name: "charge",
			});
			const received = Promise.withResolvers<void>();
			const retired = Promise.withResolvers<void>();
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: brokerUrl() }),
			});
			flumes.push(flume);
			flume.topic(topic.name);
			const subscription = flume.on(topic.name, "charge", {
				handle: async () => {
					received.resolve();
					await retired.promise;
					throw new PermanentFailure("the order cannot be charged");
				},
			});
			await flume.start();
			await flume.emit(topic.name, "order-1");
			await received.promise;

			await retireAndDeleteParking(charge).finally(() => retired.resolve());
			const outcome = await subscription.terminal;

			expect([
				outcome.status === "terminal" && outcome.reason,
				await inspector.exists(parkingStreamKey(charge)),
			]).toEqual(["retired", 0]);
		});
	});

	describe("when the server's release cannot be read", () => {
		it("refuses to connect", async () => {
			await using user = await aclUser(["~*", "&*", "+@all", "-info"]);
			const broker = redisBroker({ url: user.url })(flumeInstance());
			brokers.push(broker);

			const refusal = await broker.connect(new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect(refusal).toEqual(errorReply("NOPERM"));
		});
	});

	describe.each(["multi", "exec"])(
		"when the server denies its credentials the %s command",
		(denied) => {
			it("refuses to connect", async () => {
				await using user = await aclUser(["~*", "&*", "+@all", `-${denied}`]);
				const broker = redisBroker({ url: user.url })(flumeInstance());
				brokers.push(broker);

				const refusal = await rejectionOf(
					broker.connect(new AbortController().signal),
				);

				expect(refusal).toEqual(
					expect.objectContaining({
						constructor: SimpleError,
						message: expect.stringContaining(
							`no permissions to run the '${denied}' command`,
						),
					}),
				);
			});
		},
	);

	describe("when the server refuses its credentials", () => {
		it("refuses to connect at once, with the server's reply", async () => {
			const url = new URL(brokerUrl());
			url.username = "flume";
			url.password = "wrong";
			const broker = redisBroker({ url: url.toString() })(flumeInstance());
			brokers.push(broker);

			const refusal = await rejectionOf(
				broker.connect(new AbortController().signal),
			);

			expect(refusal).toEqual(errorReply("WRONGPASS"));
		});

		it("refuses at once a subscription whose reading connection it refuses", async () => {
			await using user = await aclUser(["~*", "&*", "+@all"]);
			const broker = await connectedBroker(flumeInstance(), user.url);
			const declared = declaration(uniqueTopic());
			await new Declarer(broker.topology).declare(declared);
			await inspector.aclSetUser(user.name, ["resetpass", ">rotated"]);

			const refusal = await rejectionOf(
				consume(broker, declared.subscriptions[0], async () => {}),
			);

			expect(refusal).toEqual(errorReply("WRONGPASS"));
		});
	});

	describe("when it closes while a connect is still dialling", () => {
		it("rejects the connect and leaves no connection open", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const broker = redisBroker({ url: proxy.url })(flumeInstance());
			const connecting = broker.connect(new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				1_000,
				systemClock,
			);

			await broker.close(new AbortController().signal);

			expect([await connecting, broker.connected]).toEqual([
				expect.objectContaining({ constructor: BrokerClosedError }),
				false,
			]);
			await pollUntil(
				"every dialled connection closes",
				() => proxy.connectionsHeld === 0,
				1_000,
				systemClock,
			);
		});
	});

	describe("when a connection drops while a close waits for its replies", () => {
		it("closes without waiting for its signal", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const publishSent = Promise.withResolvers<void>();
			proxy.filterConnections(() =>
				holdRedisRepliesAfter((args) => {
					const publish = args[0] === "XADD" && args.includes("NOMKSTREAM");
					if (publish) publishSent.resolve();
					return publish;
				}),
			);
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			const topic = uniqueTopic();
			await new Declarer(broker.topology).declare(declaration(topic));
			const publishing = broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.then(
					() => "published",
					() => "rejected",
				);
			await publishSent.promise;
			const closing = broker.close(new AbortController().signal);
			await pollUntil(
				"only the publishing connection is still closing",
				() => proxy.activeConnections === 1,
				1_000,
				systemClock,
			);

			proxy.sever();

			expect([await closing, await publishing]).toEqual([
				undefined,
				"rejected",
			]);
		});
	});

	describe("when a close outlasts its signal", () => {
		it("ends the connection still closing and rejects naming it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const publishSent = Promise.withResolvers<void>();
			proxy.filterConnections(() =>
				holdRedisRepliesAfter((args) => {
					const publish = args[0] === "XADD" && args.includes("NOMKSTREAM");
					if (publish) publishSent.resolve();
					return publish;
				}),
			);
			const instance = flumeInstance();
			const broker = await connectedBroker(instance, proxy.url);
			const topic = uniqueTopic();
			await new Declarer(broker.topology).declare(declaration(topic));
			const publishing = broker
				.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				)
				.then(
					() => "published",
					() => "rejected",
				);
			await publishSent.promise;
			const deadline = new AbortController();
			const reason = new Error("the stop deadline passed");

			const closing = broker.close(deadline.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"only the publishing connection is still closing",
				() => proxy.activeConnections === 1,
				1_000,
				systemClock,
			);
			deadline.abort(reason);
			const closed = await closing;
			await pollUntil(
				"every connection closes",
				() => proxy.activeConnections === 0,
				1_000,
				systemClock,
			);

			expect([closed, await publishing]).toEqual([
				expect.objectContaining({
					constructor: CloseIncompleteError,
					outstanding: [`flume:${instance.id}:publish`],
					cause: reason,
				}),
				"rejected",
			]);
		});
	});

	describe("when its connection drops while an acknowledgement batch waits for its reply", () => {
		it("acknowledges the delivery once the connection is back, so it is handled once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const probe = new FakeProbe();
			const flume = new Flume({
				namespace: "billing",
				broker: redisBroker({ url: proxy.url }),
				probe,
			});
			flumes.push(flume);
			flume.topic(topic.name);
			const handler = new RecordingHandler();
			flume.on(topic.name, "charge", handler, {
				leaseMs: MIN_LEASE_MS,
			});
			await flume.start();
			const acknowledging = proxy.stallOn("XACK");

			await flume.emit(topic.name, { order: 1 });
			await acknowledging;
			proxy.sever();
			proxy.resume();
			await pollUntil(
				"the delivery is acknowledged",
				() => probe.handledCalls.length === 1,
				5_000,
				systemClock,
			);

			expect({
				ackFailed: probe.ackFailedCalls,
				runs: handler.events.map((event) => event.deliveryCount),
				pending: (
					await inspector.xPending(topicStreamKey(topic), "billing:charge")
				).pending,
			}).toEqual({ ackFailed: [], runs: [1], pending: 0 });
		});
	});

	describe("when the server is unreachable for a minute under publish load", () => {
		/** A full publish window each second of the outage, each settled before the next second. */
		async function emitEachSecond(
			flume: Flume,
			topic: Topic,
			clock: FakeClock,
		): Promise<string[]> {
			const outcomes: string[] = [];
			for (let second = 0; second < OUTAGE_SECONDS; second++) {
				const window = Array.from(
					{ length: PUBLISH_WINDOW_MAX_COUNT },
					(_, order) => outcomeOf(flume.emit(topic.name, { second, order })),
				);
				outcomes.push(...(await Promise.all(window)));
				clock.advance(1_000);
			}
			return outcomes;
		}

		it("refuses every emit as disconnected and stores none", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const topic = uniqueTopic();
			const handler = new HeldHandler();
			const built: Broker[] = [];
			const clock = new FakeClock();
			const flume = new Flume({
				namespace: "billing",
				clock,
				broker: (instance) => {
					const broker = redisBroker({ url: proxy.url })(instance);
					built.push(broker);
					return broker;
				},
				probe: new FakeProbe(),
			});
			flumes.push(flume);
			flume.topic(topic.name);
			flume.on(topic.name, "charge", handler);
			await flume.start();
			const slots = 4;
			await Promise.all(
				Array.from({ length: slots }, (_, order) =>
					flume.emit(topic.name, { order }),
				),
			);
			await pollUntil(
				"every slot is held",
				() => handler.running === slots,
				5_000,
				systemClock,
			);

			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !built[0].connected,
				5_000,
				systemClock,
			);
			const outcomes = await emitEachSecond(flume, topic, clock);
			proxy.acceptNew();
			await pollUntil(
				"the broker reads connected",
				() => built[0].connected,
				10_000,
				systemClock,
			);
			const stored = await inspector.xLen(topicStreamKey(topic));
			handler.release();
			await flume.stop();

			expect({
				outcomes: tally(outcomes),
				storedDuringOutage: stored - slots,
			}).toEqual({
				outcomes: { disconnected: OUTAGE_SECONDS * PUBLISH_WINDOW_MAX_COUNT },
				storedDuringOutage: 0,
			});
		});
	});

	describe("connected", () => {
		it("reads disconnected before it connects", () => {
			const broker = redisBroker({ url: brokerUrl() })(flumeInstance());

			expect(broker.connected).toBe(false);
		});

		it("reads connected once connected", async () => {
			const broker = await connectedBroker();

			expect(broker.connected).toBe(true);
		});

		it("reads disconnected once closed", async () => {
			const broker = await connectedBroker();

			await broker.close(new AbortController().signal);

			expect(broker.connected).toBe(false);
		});

		it("reads disconnected while the server is unreachable and connected once it returns", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			proxy.acceptNew();

			await pollUntil(
				"the broker reads connected",
				() => broker.connected,
				15_000,
				systemClock,
			);
		});
	});

	describe("broker probe", () => {
		it("reports connected, then one disconnect and one reconnect across an outage", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const probe = new RecordingBrokerProbe();
			const broker = redisBroker({ url: proxy.url, probe })(flumeInstance());
			brokers.push(broker);
			await broker.connect(new AbortController().signal);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the probe hears of the disconnect",
				() => !broker.connected && probe.connectionEvents.length === 2,
				5_000,
				systemClock,
			);

			proxy.acceptNew();

			await pollUntil(
				"the broker reads connected",
				() => broker.connected,
				15_000,
				systemClock,
			);
			expect(probe.connectionEvents).toEqual([
				"connected",
				"disconnected",
				"reconnected",
			]);
		});

		it("reports why it lost its connection and why its dials fail", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const probe = new RecordingBrokerProbe();
			const broker = redisBroker({ url: proxy.url, probe })(flumeInstance());
			brokers.push(broker);
			await broker.connect(new AbortController().signal);
			const closedByPeer = expect.stringMatching(
				/^(Socket closed unexpectedly|read ECONNRESET)$/,
			);
			proxy.refuseNew();

			proxy.sever();

			await pollUntil(
				"a failed dial is reported",
				() => probe.dialFailedCauses.length > 0,
				5_000,
				systemClock,
			);
			expect([probe.disconnectedCauses, probe.dialFailedCauses[0]]).toEqual([
				[expect.objectContaining({ message: closedByPeer })],
				expect.objectContaining({ message: closedByPeer }),
			]);
		});

		it("reports no disconnect when it closes", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = redisBroker({ url: brokerUrl(), probe })(flumeInstance());
			await broker.connect(new AbortController().signal);

			await broker.close(new AbortController().signal);

			expect(probe.connectionEvents).toEqual(["connected"]);
		});

		it("reports nothing of a connect whose signal aborted, once the server answers it", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const probe = new RecordingBrokerProbe();
			const broker = redisBroker({ url: proxy.url, probe })(flumeInstance());
			brokers.push(broker);
			const starting = new AbortController();
			const lastAnswerHeld = proxy.stallOn("persistence");
			const connected = rejectionOf(broker.connect(starting.signal));
			await lastAnswerHeld;
			starting.abort(new Error("start deadline"));
			await connected;

			proxy.resume();
			await broker.topology.serverTime();

			expect(probe.connectionEvents).toEqual([]);
		});

		it("reports a connect after a close as connected, with no outage", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = redisBroker({ url: brokerUrl(), probe })(flumeInstance());
			brokers.push(broker);
			await broker.connect(new AbortController().signal);
			await broker.close(new AbortController().signal);

			await broker.connect(new AbortController().signal);

			expect(probe.connectionEvents).toEqual(["connected", "connected"]);
		});
	});

	describe("when the signal of a preparation aborts before the server answers its reading connection", () => {
		it("rejects with the signal's reason and leaves no connection open", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(flumeInstance(), proxy.url);
			const declared = declaration(uniqueTopic());
			await new Declarer(broker.topology).declare(declared);
			const stopping = new AbortController();
			proxy.holdNew();
			const prepared = rejectionOf(
				broker.prepare(
					declared.subscriptions[0],
					{ leaseMs: DEFAULT_LEASE_MS, removesAcknowledged: false },
					async () => {},
					stopping.signal,
				),
			);
			await pollUntil(
				"the reading connection waits for the server",
				() => proxy.connectionsHeld === 1,
				5_000,
				systemClock,
			);

			stopping.abort(new Error("the consumer stopped"));

			expect(await prepared).toEqual(new Error("the consumer stopped"));
			await pollUntil(
				"the reading connection is closed",
				() => proxy.connectionsHeld === 0,
				5_000,
				systemClock,
			);
		});
	});

	describe("connections", () => {
		it("names a control, a publishing and a transaction connection, and one reading connection per subscription", async () => {
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await connectedBroker(instance);
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);

			consumers.push(
				await consume(broker, declared.subscriptions[0], async () => {}),
			);

			expect(await namedConnections(`flume:${instance.id}:`)).toEqual([
				`flume:${instance.id}:control`,
				`flume:${instance.id}:publish`,
				`flume:${instance.id}:read:${topic.name}:shipping:label`,
				`flume:${instance.id}:transaction`,
			]);
		});

		it("reads on the reading connection, publishes on the publishing connection and writes first record entries on the transaction connection", async () => {
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await connectedBroker(instance);
			const declared = declaration(topic);
			const delivered = Promise.withResolvers<DeliveredMessage>();

			const commands = await monitored(inspector, async () => {
				await new Declarer(broker.topology).declare(declared);
				consumers.push(
					await consume(broker, declared.subscriptions[0], async (msg) =>
						delivered.resolve(msg),
					),
				);
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await delivered.promise;
			});

			expect({
				reads: connectionsRunning(commands, "XREADGROUP"),
				publishes: connectionsRunning(
					commands,
					"XADD",
					`flume:{${topic.name}}:stream`,
					"NOMKSTREAM",
				),
				recordWrites: connectionsRunning(commands, "SET"),
			}).toEqual({
				reads: [`flume:${instance.id}:read:${topic.name}:shipping:label`],
				publishes: [`flume:${instance.id}:publish`],
				recordWrites: [`flume:${instance.id}:transaction`],
			});
		});

		it("reads each record entry on the control connection", async () => {
			const topic = uniqueTopic();
			const instance = flumeInstance();
			const broker = await connectedBroker(instance);
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);

			const commands = await monitored(inspector, async () => {
				await broker.topology.readEntry({ kind: "topic", topic });
				await broker.topology.readEntry({
					kind: "subscription",
					subscription: declared.subscriptions[0],
				});
			});

			expect(connectionsRunning(commands, "GET")).toEqual([
				`flume:${instance.id}:control`,
			]);
		});
	});
});
