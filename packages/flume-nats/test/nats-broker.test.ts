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
	Clock,
	CloseIncompleteError,
	DeadlineExceededError,
	DeliveredMessage,
	DeliveryMode,
	EventId,
	Flume,
	InvalidFlumeConfigurationError,
	MAX_LEASE_MS,
	ParkedOptions,
	ParkingPage,
	PermanentFailure,
	PublishRefusedError,
	PublishRejectedError,
	RedrivenEntries,
	RedriveRules,
	Retention,
	RetireOptions,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SubscriptionAddress,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
	TopologyLostError,
	TopologyReadRefusedError,
	TopologyWriteRefusedError,
} from "@joaofnds/flume";
import {
	consume,
	createFlumeInstance,
	DEFAULT_DEDUPLICATION_WINDOW_MS,
	DEFAULT_PARKING_AGE_MS,
	Declarer,
	Envelope,
	FakeClock,
	FakeProbe,
	FakeRandom,
	MIN_LEASE_MS,
	PUBLISH_WINDOW_MAX_COUNT,
	RecordingHandler,
	ThrowingProbe,
} from "@joaofnds/flume/testing";
import {
	dropNatsPublishes,
	elapsed,
	FaultProxy,
	HeldHandler,
	outcomeOf,
	pollUntil,
	tally,
} from "@joaofnds/flume-test-support";
import {
	AckPolicy,
	DeliverPolicy,
	DiscardPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	jetstream,
	jetstreamManager,
	RetentionPolicy,
	StorageType,
} from "@nats-io/jetstream";
import {
	AuthorizationError,
	ConnectionOptions,
	connect,
	NatsConnection,
	nanos,
	PermissionViolationError,
	RequestError,
	TimeoutError,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { NatsBroker } from "../src/nats-broker";
import { NatsBrokerAlreadyConnectedError } from "../src/nats-broker-already-connected-error";
import {
	consumerName,
	gapRecordSubject,
	instancePositionName,
	lossRecordSubject,
	TOPOLOGY_STREAM,
	topicSubject,
} from "../src/nats-names";
import {
	JetStreamSession,
	NatsTopologyStore,
} from "../src/nats-topology-store";
import {
	IN_PROCESS_RETRY_DELAY_MS,
	PUBLISH_REQUEST_TIMEOUT_MS,
} from "../src/repeated-while-in-process";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "../src/test-support/throwing-broker-probe";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { inProcessAnswers } from "./support/in-process-answers";
import { storedAtMs } from "./support/stored-at-ms";

const unbounded = new AbortController().signal;
const HOUR_MS = 60 * 60 * 1000;
const OUTAGE_SECONDS = 60;

class RecordedDials {
	readonly connections: NatsConnection[] = [];

	readonly dial = async (options?: ConnectionOptions) => {
		const connection = await connect(options);
		this.connections.push(connection);
		return connection;
	};
}

interface OutageBytes {
	readonly disconnected: Promise<number>;
	readonly reconnected: Promise<number>;
}

function outBytesAcrossOutage(connection: NatsConnection): OutageBytes {
	const disconnected = Promise.withResolvers<number>();
	const reconnected = Promise.withResolvers<number>();
	void (async () => {
		for await (const status of connection.status()) {
			if (status.type === "disconnect")
				disconnected.resolve(connection.stats().outBytes);
			if (status.type === "reconnect")
				reconnected.resolve(connection.stats().outBytes);
		}
	})();

	return {
		disconnected: disconnected.promise,
		reconnected: reconnected.promise,
	};
}

const REPLICAS_NOT_SUPPORTED = 10074;
const MAX_TOPIC_NAME_LENGTH = 128;
const MAX_PART_NAME_LENGTH = 64;
const systemClock = new SystemClock();
const random = new SystemRandom();

interface StoredEntry {
	readonly declaredAt: number;
	readonly [field: string]: unknown;
}

interface TestTopic {
	readonly topic: Topic;
	readonly token: string;
}

function asUser(user: string) {
	return usernamePasswordAuthenticator(user, user);
}

function declaration(
	topic: Topic,
	namespace = "shipping",
	retention = Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
) {
	return {
		topics: [new TopicDeclaration({ topic, owner: "billing", retention })],
		subscriptions: [
			new Subscription({
				topic,
				namespace,
				name: "label.print",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
			}),
		],
	};
}

function broadcastSubscription(topic: Topic, leaseMs?: number): Subscription {
	return new Subscription({
		topic,
		namespace: "shipping",
		name: "label.print",
		handler: new RecordingHandler(),
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Broadcast,
		leaseMs,
	});
}

function uniqueTopic(): TestTopic {
	const id = random.id();
	return { topic: new Topic(`orders.${id}`), token: `orders_${id}` };
}

/** Publishes one message per value, in order, holding the value under the event id `e-<value>`. */
async function publishedEach(
	broker: Broker,
	topic: Topic,
	values: readonly number[],
): Promise<void> {
	for (const value of values)
		await broker.publish(
			topic,
			new Uint8Array([value]),
			new EventId({ producer: "billing", value: `e-${value}` }),
		);
}

describe("NatsBroker", () => {
	let inspector: NatsConnection;
	let manager: JetStreamManager;
	let brokers: Broker[];
	let flumes: Flume[];
	let consumers: RunningConsumer[];

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterAll(() => inspector.close());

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

	const CONNECTION_STATE = { open: 0, closed: 1 } as const;

	async function asSystem<T>(
		query: (system: NatsConnection) => Promise<T>,
	): Promise<T> {
		const system = await connect({
			servers: brokerUrl(),
			authenticator: asUser("sys"),
		});
		try {
			return await query(system);
		} finally {
			await system.close();
		}
	}

	function connectionMark(): Promise<number> {
		return asSystem(async (system) => {
			if (!system.info) throw new Error("the system connection has no info");
			return system.info.client_id;
		});
	}

	function connectionsSince(
		mark: number,
		user: string,
		state: "open" | "closed" = "open",
	): Promise<number> {
		return asSystem(async (system) => {
			const reply = await system.request(
				"$SYS.REQ.SERVER.PING.CONNZ",
				JSON.stringify({ auth: true, user, state: CONNECTION_STATE[state] }),
			);
			const { connections } = reply.json<{
				data: { connections: { cid: number }[] };
			}>().data;
			return connections.filter(({ cid }) => cid > mark).length;
		});
	}

	async function connectedBroker(
		clock: Clock = new SystemClock(),
		server = brokerUrl(),
		replicas = 1,
	): Promise<Broker> {
		const broker = natsBroker({ servers: [server], replicas })(
			createFlumeInstance({ clock, random }),
		);
		brokers.push(broker);

		await broker.connect(new AbortController().signal);
		return broker;
	}

	async function connectedAs(user: string): Promise<Broker> {
		const broker = natsBroker({
			servers: [brokerUrl()],
			replicas: 1,
			authenticator: asUser(user),
		})(createFlumeInstance({ clock: new SystemClock(), random }));
		brokers.push(broker);

		await broker.connect(new AbortController().signal);
		return broker;
	}

	async function connectedDeduplicating(
		clock: Clock = new SystemClock(),
		server = brokerUrl(),
	): Promise<Broker> {
		const broker = natsBroker({
			servers: [server],
			replicas: 1,
			deduplication: true,
		})(createFlumeInstance({ clock, random }));
		brokers.push(broker);

		await broker.connect(new AbortController().signal);
		return broker;
	}

	async function messageIds(token: string): Promise<readonly string[]> {
		const stream = `flume__${token}`;
		const { messages } = (await manager.streams.info(stream)).state;
		const ids: string[] = [];
		for (let seq = 1; seq <= messages; seq++) {
			const stored = await manager.streams.getMessage(stream, { seq });
			ids.push(stored?.header?.get("Nats-Msg-Id") ?? "");
		}
		return ids;
	}

	async function serverTimeMs(): Promise<number> {
		const { ts } = await manager.streams.info("flume_topology");
		if (ts === undefined) throw new Error("stream info carries no server time");
		return Date.parse(ts);
	}

	async function ackPending(token: string): Promise<number> {
		const info = await manager.consumers.info(
			`flume__${token}`,
			"shipping__label_print",
		);
		return info.num_ack_pending;
	}

	async function entry(subject: string) {
		const stored = await manager.streams.getMessage("flume_topology", {
			last_by_subj: subject,
		});
		if (stored === null) throw new Error(`no record entry on ${subject}`);
		return { seq: stored.seq, value: stored.json<StoredEntry>() };
	}

	async function deleteRecordStream(): Promise<void> {
		await manager.streams.delete("flume_topology").catch((error: unknown) => {
			if (
				!(error instanceof JetStreamApiError) ||
				error.code !== JetStreamApiCodes.StreamNotFound
			)
				throw error;
		});
	}

	describe("connect", () => {
		it("authenticates with the authenticator it is given", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			const mark = await connectionMark();

			await broker.connect(new AbortController().signal);

			expect(await connectionsSince(mark, "billing")).toBe(1);
		});

		it("closes its connection when its user may not use JetStream", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: asUser("nojs"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			const mark = await connectionMark();

			const failure = await broker.connect(new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect(failure).toEqual(expect.any(Error));
			await pollUntil(
				"the refused connection closes",
				async () =>
					(await connectionsSince(mark, "nojs", "closed")) === 1 &&
					(await connectionsSince(mark, "nojs")) === 0,
				5_000,
				systemClock,
			);
		});

		it("refuses a second connect without dialling again", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			await broker.connect(new AbortController().signal);
			const mark = await connectionMark();

			const failure = await broker.connect(new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect([failure, await connectionsSince(mark, "billing")]).toEqual([
				expect.any(NatsBrokerAlreadyConnectedError),
				0,
			]);
		});

		it("refuses a connect made while the first is still dialling", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			const mark = await connectionMark();

			const outcomes = await Promise.allSettled([
				broker.connect(new AbortController().signal),
				broker.connect(new AbortController().signal),
			]);

			expect([
				outcomes.map(({ status }) => status),
				await connectionsSince(mark, "billing"),
			]).toEqual([["fulfilled", "rejected"], 1]);
		});

		it("rejects with its signal's reason while the server has not answered the handshake", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const broker = natsBroker({ servers: [proxy.url], replicas: 1 })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);
			const dial = new AbortController();
			const reason = new Error("gave up");
			const connecting = broker.connect(dial.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				1_000,
				systemClock,
			);

			dial.abort(reason);

			expect(await connecting).toBe(reason);
		});

		it("dials again once a dial has gone unanswered for 5 seconds", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => {
				dials += 1;
			});
			proxy.holdNew();
			const broker = natsBroker({ servers: [proxy.url], replicas: 1 })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);
			const connecting = broker.connect(new AbortController().signal);
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				1_000,
				systemClock,
			);

			proxy.acceptNew();

			await Promise.all([
				connecting,
				pollUntil(
					"the broker connects",
					() => broker.connected,
					6_000,
					systemClock,
				),
			]);

			expect(dials).toBe(2);
		});

		it("dials nothing when its signal has already aborted", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const broker = natsBroker({ servers: [proxy.url], replicas: 1 })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);
			const reason = new Error("gave up");

			const connecting = await broker.connect(AbortSignal.abort(reason)).then(
				() => undefined,
				(error: unknown) => error,
			);

			const closing = await broker.close(AbortSignal.abort()).then(
				() => "closed",
				(error: unknown) => error,
			);
			expect([connecting, closing]).toEqual([reason, "closed"]);
		});

		it("closes a connection that arrives after its signal aborted", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			const mark = await connectionMark();
			const dial = new AbortController();
			const connecting = broker.connect(dial.signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			dial.abort();

			await connecting;
			await pollUntil(
				"the late connection closes",
				async () =>
					(await connectionsSince(mark, "billing", "closed")) === 1 &&
					(await connectionsSince(mark, "billing")) === 0,
				5_000,
				systemClock,
			);
		});

		it("reports a dial that fails after its signal aborted as a failed dial", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const probe = new RecordingBrokerProbe();
			const broker = natsBroker({ servers: [proxy.url], replicas: 1, probe })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);
			const dial = new AbortController();
			const connecting = broker.connect(dial.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"the broker dials",
				() => proxy.connectionsHeld > 0,
				1_000,
				systemClock,
			);
			dial.abort();
			await connecting;

			proxy.close();

			await pollUntil(
				"the broker probe hears of the failed dial",
				() => probe.dialFailures.length === 1,
				5_000,
				systemClock,
			);
			expect(probe.abandonedConnectionFailures).toEqual([]);
		});

		it("reports a late connection it could not close", async () => {
			const refusal = new Error("the close failed");
			const probe = new RecordingBrokerProbe();
			const broker = new NatsBroker(
				createFlumeInstance({ clock: new SystemClock(), random }),
				{ servers: [brokerUrl()], replicas: 1, probe },
				async (options) => {
					const connection = await connect(options);
					const close = connection.close.bind(connection);
					connection.close = async () => {
						await close();
						throw refusal;
					};
					return connection;
				},
			);
			const dial = new AbortController();
			const connecting = rejectionOf(broker.connect(dial.signal));

			dial.abort();
			await connecting;
			await broker.close(new AbortController().signal);

			expect({
				abandoned: probe.abandonedConnectionFailures,
				dials: probe.dialFailures,
			}).toEqual({
				abandoned: [expect.objectContaining({ message: refusal.message })],
				dials: [],
			});
		});

		it("rejects a connect overtaken by a close and closes its connection once it arrives", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			const mark = await connectionMark();
			const connecting = broker.connect(new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			await broker.close(new AbortController().signal);

			expect([await connecting, broker.connected]).toEqual([
				expect.objectContaining({ constructor: BrokerClosedError }),
				false,
			]);
			await pollUntil(
				"the late connection closes",
				async () =>
					(await connectionsSince(mark, "billing", "closed")) === 1 &&
					(await connectionsSince(mark, "billing")) === 0,
				5_000,
				systemClock,
			);
		});

		it("keeps dialling while the server refuses connections and connects once it accepts", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => dials++);
			proxy.refuseNew();
			const broker = natsBroker({ servers: [proxy.url], replicas: 1 })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);
			const connecting = broker.connect(new AbortController().signal);
			await pollUntil(
				"the broker dials twice",
				() => dials >= 2,
				5_000,
				systemClock,
			);

			proxy.acceptNew();

			await connecting;
			expect(broker.connected).toBe(true);
		});

		it("reports why each dial before the first connection failed", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = natsBroker({
				servers: ["nats://127.0.0.1:1"],
				replicas: 1,
				probe,
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			const giveUp = new AbortController();
			const connecting = rejectionOf(broker.connect(giveUp.signal));

			await pollUntil(
				"two failed dials are reported",
				() => probe.dialFailures.length === 2,
				5_000,
				systemClock,
			);
			giveUp.abort();
			await connecting;

			expect(probe.dialFailures.map(({ name }) => name)).toEqual([
				"ConnectionError",
				"ConnectionError",
			]);
		});

		it("never connects in the clear when given tls: servers", async () => {
			let dials = 0;
			using proxy = await FaultProxy.start(brokerUrl(), () => dials++);
			const broker = natsBroker({
				servers: [proxy.url.replace("nats:", "tls:")],
				replicas: 1,
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			const deadline = new AbortController();
			const reason = new Error("gave up");

			const failure = broker.connect(deadline.signal).then(
				() => undefined,
				(error: unknown) => error,
			);
			await pollUntil(
				"the broker dials twice",
				() => dials >= 2,
				5_000,
				systemClock,
			);
			deadline.abort(reason);

			expect([await failure, broker.connected]).toEqual([reason, false]);
		});

		it("rejects at once when the server refuses its credentials", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				replicas: 1,
				authenticator: usernamePasswordAuthenticator("billing", "wrong"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));

			const failure = await broker.connect(new AbortController().signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			expect(failure).toEqual(
				expect.objectContaining({ constructor: AuthorizationError }),
			);
		});

		it("keeps serving on its first connection after refusing a second", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			await Promise.allSettled([broker.connect(new AbortController().signal)]);

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(await entry(`flume_topology.topic.${token}`)).toEqual(
				expect.objectContaining({ seq: expect.any(Number) }),
			);
		});
	});

	describe("when a broadcast instance is gone without stopping", () => {
		/** A topic age of a minute sweeps it every 6 s at most, and the shortest lease puts the broadcast threshold at 15 s. */
		const AGE_MS = 60_000;
		const THRESHOLD_MS = 3 * MIN_LEASE_MS;
		/** The held delivery's ack wait, then the threshold, then the server's check, which ran within 12 s of the threshold in probes. */
		const REMOVED_WITHIN_MS = MIN_LEASE_MS + THRESHOLD_MS + 20_000;

		function refreshingCache(topic: Topic, probe = new FakeProbe()): Flume {
			const flume = new Flume({
				namespace: "billing",
				broker: natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: asUser("billing"),
				}),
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

		/** The consumer a broadcast instance left behind, created as that instance created it. */
		async function leftBehind(topic: Topic, instanceId: string) {
			const session: JetStreamSession = {
				connection: inspector,
				manager,
				client: jetstream(inspector),
				state: { connected: true },
			};
			const subscription = new Subscription({
				topic,
				namespace: "billing",
				name: "refresh-cache",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
			});
			await new NatsTopologyStore({
				session: () => session,
				replicas: 1,
				instance: { id: instanceId, clock: systemClock, random },
			}).createPosition(subscription, "new");
			return instancePositionName({ subscription, instanceId });
		}

		async function consumerNames(token: string): Promise<string[]> {
			const names: string[] = [];
			for await (const { name } of manager.consumers.list(`flume__${token}`))
				names.push(name);
			return names.sort();
		}

		it("leaves the server to remove the consumer of a gone instance once the threshold passes, after the ack wait of a delivery it held, and keeps the consumers of live quiet instances", async () => {
			const { topic, token } = uniqueTopic();
			const probes = [new FakeProbe(), new FakeProbe()];
			const live = probes.map((probe) => refreshingCache(topic, probe));
			await Promise.all(live.map((flume) => flume.start()));
			const holding = await leftBehind(topic, "00000000deadbeef");
			const holdingNothing = await leftBehind(topic, "00000000ceadbeef");
			await live[0].emit(topic.name, "refresh");
			const held = await (
				await jetstream(inspector).consumers.get(`flume__${token}`, holding)
			).next({ expires: 5_000 });
			const gone = systemClock.monotonicNow();

			await pollUntil(
				"the consumers of the gone instances are deleted",
				async () => {
					const names = await consumerNames(token);
					return !names.includes(holding) && !names.includes(holdingNothing);
				},
				REMOVED_WITHIN_MS,
				systemClock,
			);

			expect({
				held: held !== null,
				waitedAThreshold: systemClock.monotonicNow() - gone >= THRESHOLD_MS,
				consumers: await consumerNames(token),
				liveGaps: probes.flatMap((probe) => probe.gapCalls),
			}).toEqual({
				held: true,
				waitedAThreshold: true,
				consumers: live
					.map((flume) => `billing__refresh-cache__b__${flume.instanceId}`)
					.sort(),
				liveGaps: [],
			});
		}, 90_000);

		it("deletes the consumer of every instance of a retired broadcast subscription, a gone instance's included", async () => {
			const { topic, token } = uniqueTopic();
			const live = refreshingCache(topic);
			await live.start();
			await leftBehind(topic, "00000000deadbeef");
			const retiring = new Flume({
				namespace: "billing",
				broker: natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: asUser("billing"),
				}),
				probe: new FakeProbe(),
			});
			flumes.push(retiring);

			await retiring.retire([
				{ topic: topic.name, subscription: "refresh-cache" },
			]);

			expect(await consumerNames(token)).toEqual([]);
		});

		it("keeps the consumer of a live instance whose one slot stays busy until the gone instance's is deleted, and it delivers again once the slot frees", async () => {
			const { topic, token } = uniqueTopic();
			const handler = new HeldHandler();
			const probe = new FakeProbe();
			const flume = new Flume({
				namespace: "billing",
				broker: natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: asUser("billing"),
				}),
				probe,
			});
			flumes.push(flume);
			flume.topic(topic.name);
			flume.on(topic.name, "refresh-cache", handler, {
				delivery: DeliveryMode.Broadcast,
				leaseMs: MIN_LEASE_MS,
				slots: 1,
			});
			await flume.start();
			const busy = `billing__refresh-cache__b__${flume.instanceId}`;
			const { created } = await manager.consumers.info(`flume__${token}`, busy);
			const gone = await leftBehind(topic, "00000000deadbeef");
			await flume.emit(topic.name, "refresh");
			await pollUntil(
				"the slot is held",
				() => handler.running === 1,
				5_000,
				systemClock,
			);
			await (
				await jetstream(inspector).consumers.get(`flume__${token}`, gone)
			).next({ expires: 5_000 });

			await pollUntil(
				"the consumer of the gone instance is deleted",
				async () => !(await consumerNames(token)).includes(gone),
				REMOVED_WITHIN_MS,
				systemClock,
			);
			const kept = await manager.consumers.info(`flume__${token}`, busy);
			handler.release();
			await flume.emit(topic.name, "refresh again");

			await pollUntil(
				"the next message is delivered",
				() => handler.running === 2,
				10_000,
				systemClock,
			);
			expect({ created: kept.created, gaps: probe.gapCalls }).toEqual({
				created,
				gaps: [],
			});
		}, 90_000);
	});

	describe("when the probes throw", () => {
		it("keeps its connection while it delivers", async () => {
			const { topic } = uniqueTopic();
			const secondHandled = Promise.withResolvers<void>();
			const flume = new Flume({
				namespace: "billing",
				broker: natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: asUser("billing"),
					probe: new ThrowingBrokerProbe(),
				}),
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
			const mark = await connectionMark();

			await flume.emit(topic.name, "first");
			await flume.emit(topic.name, "second");
			await secondHandled.promise;

			expect([
				await connectionsSince(mark, "billing"),
				await connectionsSince(mark, "billing", "closed"),
			]).toEqual([0, 0]);
		});
	});

	describe("close", () => {
		it("rejects naming the connection still dialling when its signal aborts", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			proxy.holdNew();
			const broker = natsBroker({
				servers: [proxy.url],
				replicas: 1,
				probe: new RecordingBrokerProbe(),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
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
			const deadline = new AbortController();
			const reason = new Error("close deadline");
			const closing = broker.close(deadline.signal).then(
				() => undefined,
				(error: unknown) => error,
			);

			deadline.abort(reason);

			expect([await closing, await connecting]).toEqual([
				expect.objectContaining({
					constructor: CloseIncompleteError,
					outstanding: [proxy.url],
					cause: reason,
				}),
				expect.objectContaining({ constructor: BrokerClosedError }),
			]);
		});

		it("ends a connection that stops answering without waiting on the server", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic } = uniqueTopic();
			const broker = await connectedBroker(new SystemClock(), proxy.url);
			await new Declarer(broker.topology).declare(declaration(topic));
			proxy.silence();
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
			let closed = false;

			void broker.close(new AbortController().signal).then(() => {
				closed = true;
			});

			await pollUntil("the close resolves", () => closed, 1_000, systemClock);
			expect([await publishing, proxy.activeConnections]).toEqual([
				"rejected",
				0,
			]);
		});
	});

	describe("when its connection drops while an acknowledgement waits for its reply", () => {
		it("acknowledges the delivery once the connection is back, so it is handled once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic, token } = uniqueTopic();
			const probe = new FakeProbe();
			const flume = new Flume({
				namespace: "billing",
				broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
				probe,
			});
			flumes.push(flume);
			flume.topic(topic.name);
			const handler = new RecordingHandler();
			flume.on(topic.name, "charge", handler, {
				leaseMs: MIN_LEASE_MS,
			});
			await flume.start();
			const acknowledging = proxy.stallOn("+ACK");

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
					await manager.consumers.info(`flume__${token}`, "billing__charge")
				).num_ack_pending,
			}).toEqual({ ackFailed: [], runs: [1], pending: 0 });
		});
	});

	describe("when a hand-back lands after another instance claimed the delivery", () => {
		it("delivers the message again at once, so the stale hand-back costs a duplicate run and never a loss", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			const subscription = new Subscription({
				topic,
				namespace: "shipping",
				name: "label.print",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
				leaseMs: MIN_LEASE_MS,
			});
			await new Declarer(broker.topology).declare({
				topics: declaration(topic).topics,
				subscriptions: [subscription],
			});
			await broker.publish(
				topic,
				new Uint8Array([1]),
				new EventId({ producer: "billing", value: "e-1" }),
			);
			const consumer = await jetstream(inspector).consumers.get(
				`flume__${token}`,
				"shipping__label_print",
			);
			const first = await consumer.next({ expires: MIN_LEASE_MS });
			const second = await consumer.next({ expires: 2 * MIN_LEASE_MS });

			first?.nak();
			const third = await consumer.next({ expires: 1_000 });

			expect(
				[first, second, third].map((msg) => [
					msg?.seq,
					msg?.info.deliveryCount,
				]),
			).toEqual([
				[1, 1],
				[1, 2],
				[1, 3],
			]);
		});
	});

	describe("when the server is unreachable for a minute under publish load", () => {
		/** Emits a full publish window in each second of the outage, a second apart on the system clock, and returns the outcome of every emit. */
		async function emitEachSecond(
			flume: Flume,
			topic: Topic,
		): Promise<string[]> {
			const emits: Promise<string>[] = [];
			for (let second = 0; second < OUTAGE_SECONDS; second++) {
				emits.push(
					...Array.from({ length: PUBLISH_WINDOW_MAX_COUNT }, (_, order) =>
						outcomeOf(flume.emit(topic.name, { second, order })),
					),
				);
				await new Promise<void>((done) => new SystemClock().after(1_000, done));
			}
			return Promise.all(emits);
		}

		it("refuses every emit as disconnected, stores none and sends at most one extension per held slot", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic, token } = uniqueTopic();
			const dials = new RecordedDials();
			const handler = new HeldHandler();
			const flume = new Flume({
				namespace: "billing",
				broker: (instance) =>
					new NatsBroker(
						instance,
						{ servers: [proxy.url], replicas: 1 },
						dials.dial,
					),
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
			const outage = outBytesAcrossOutage(dials.connections[0]);

			proxy.refuseNew();
			proxy.sever();
			const bytesAtDisconnect = await outage.disconnected;
			const outcomes = await emitEachSecond(flume, topic);
			proxy.acceptNew();
			const bytesAtReconnect = await outage.reconnected;
			const stored = (await manager.streams.info(`flume__${token}`)).state
				.messages;
			handler.release();
			await flume.stop();

			expect({
				outcomes: tally(outcomes),
				storedDuringOutage: stored - slots,
			}).toEqual({
				outcomes: { disconnected: OUTAGE_SECONDS * PUBLISH_WINDOW_MAX_COUNT },
				storedDuringOutage: 0,
			});
			expect(bytesAtReconnect - bytesAtDisconnect).toBeLessThanOrEqual(
				slots * "+WPI".length,
			);
		}, 120_000);
	});

	describe("connected", () => {
		it("reads connected once connected", async () => {
			const broker = await connectedBroker();

			expect(broker.connected).toBe(true);
		});

		it("reads disconnected once closed", async () => {
			const broker = await connectedBroker();

			await broker.close(new AbortController().signal);

			expect(broker.connected).toBe(false);
		});

		it("reports connected to its broker probe once connected", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = natsBroker({ servers: [brokerUrl()], replicas: 1, probe })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);

			await broker.connect(new AbortController().signal);

			expect(probe.connectionEvents).toEqual(["connected"]);
		});

		it("reports a connect after a close as connected, with no outage", async () => {
			const probe = new RecordingBrokerProbe();
			const broker = natsBroker({ servers: [brokerUrl()], replicas: 1, probe })(
				createFlumeInstance({ clock: new SystemClock(), random }),
			);
			brokers.push(broker);
			await broker.connect(new AbortController().signal);
			await broker.close(new AbortController().signal);

			await broker.connect(new AbortController().signal);

			expect([probe.connectionEvents, broker.connected]).toEqual([
				["connected", "connected"],
				true,
			]);
		});

		it("reads disconnected while the server is unreachable and connected once it returns", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(new SystemClock(), proxy.url);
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

	describe("topic length", () => {
		it("reads how many messages the topic's stream holds", async () => {
			const { topic } = uniqueTopic();
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));
			await publishedEach(broker, topic, [1, 2]);

			const length = await broker.topology.topicLength(topic);

			expect(length).toBe(2);
		});
	});

	describe("publish", () => {
		it("stores an event published twice once, under the message ID of its namespace and event id, with deduplication on", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedDeduplicating();
			await new Declarer(broker.topology).declare(declaration(topic));
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			await broker.publish(topic, new Uint8Array([1]), eventId);
			await broker.publish(topic, new Uint8Array([1]), eventId);

			expect(await messageIds(token)).toEqual(["billing:e-1"]);
		});

		it("stores an event published twice twice, with no message ID, with deduplication off", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			await broker.publish(topic, new Uint8Array([1]), eventId);
			await broker.publish(topic, new Uint8Array([1]), eventId);

			expect(await messageIds(token)).toEqual(["", ""]);
		});

		it("gives up a publish still in process once 10 s have passed since its first attempt, cutting short the wait of its last request", async () => {
			const { topic } = uniqueTopic();
			const clock = new FakeClock();
			const broker = await connectedDeduplicating(clock);
			await using responder = await inProcessAnswers(topicSubject(topic));
			const idle = clock.pendingTimers;
			const eventId = new EventId({ producer: "billing", value: "e-1" });
			const publishing = broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);
			await pollUntil(
				"the broker waits to repeat the publish",
				() => clock.pendingTimers > idle,
				5_000,
				systemClock,
			);
			responder.silence();

			clock.advance(PUBLISH_REQUEST_TIMEOUT_MS - IN_PROCESS_RETRY_DELAY_MS / 2);
			const silencedAt = systemClock.monotonicNow();
			const failure = await publishing;
			const waitedMs = systemClock.monotonicNow() - silencedAt;

			expect({ failure, requests: responder.requests }).toEqual({
				failure: expect.any(TimeoutError),
				requests: 2,
			});
			expect(waitedMs).toBeLessThan(1_000);
		});

		it("refuses a publish still in process as disconnected once its connection drops, so its repeat does not queue", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic } = uniqueTopic();
			const clock = new FakeClock();
			const broker = await connectedDeduplicating(clock, proxy.url);
			await using _ = await inProcessAnswers(topicSubject(topic));
			const idle = clock.pendingTimers;
			const eventId = new EventId({ producer: "billing", value: "e-1" });
			const publishing = broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);
			await pollUntil(
				"the broker waits to repeat the publish",
				() => clock.pendingTimers > idle,
				5_000,
				systemClock,
			);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			clock.advance(2 * IN_PROCESS_RETRY_DELAY_MS);

			expect(await publishing).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
					eventId,
				}),
			);
		});

		it("refuses as disconnected at once while the server is unreachable, so nothing queues", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic } = uniqueTopic();
			const broker = await connectedBroker(new SystemClock(), proxy.url);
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

			const refusal = await Promise.race([
				rejectionOf(broker.publish(topic, new Uint8Array([1]), eventId)),
				elapsed(0, systemClock).then(() => "still waiting"),
			]);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: PublishRefusedError,
					reason: "disconnected",
					eventId,
				}),
			);
		});

		it("rejects as permission when its user may not publish to the topic, keeping the server's error and storing nothing", async () => {
			const { topic, token } = uniqueTopic();
			await new Declarer((await connectedBroker()).topology).declare(
				declaration(topic),
			);
			const broker = await connectedAs("nopublish");
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const rejection = await broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);

			expect({
				rejection,
				stored: (await manager.streams.info(`flume__${token}`)).state.messages,
			}).toEqual({
				rejection: expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "permission",
					eventId,
					cause: expect.any(Error),
				}),
				stored: 0,
			});
		});

		it("rejects as lost once its topic stream was deleted, keeping the server's error and storing nothing", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));
			await manager.streams.delete(`flume__${token}`);
			const eventId = new EventId({ producer: "billing", value: "e-1" });

			const rejection = await broker
				.publish(topic, new Uint8Array([1]), eventId)
				.then(
					() => "published",
					(error: unknown) => error,
				);

			expect(rejection).toEqual(
				expect.objectContaining({
					constructor: PublishRejectedError,
					reason: "lost",
					eventId,
					cause: expect.any(Error),
				}),
			);
		});
	});

	describe("when the server refuses every redial", () => {
		it("waits on the reconnect delay curve before each redial", async () => {
			const dialledAt: number[] = [];
			using proxy = await FaultProxy.start(brokerUrl(), () =>
				dialledAt.push(systemClock.monotonicNow()),
			);
			const broker = natsBroker({ servers: [proxy.url], replicas: 1 })(
				createFlumeInstance({
					clock: new SystemClock(),
					random: new FakeRandom(0.5),
				}),
			);
			brokers.push(broker);
			await broker.connect(new AbortController().signal);
			proxy.refuseNew();

			proxy.sever();
			await pollUntil(
				"four redials arrive",
				() => dialledAt.length >= 5,
				10_000,
				systemClock,
			);

			const redials = dialledAt.slice(1, 5);
			const curve = [250, 500, 1_000];
			const tooSoon = curve.filter(
				(delayMs, index) => redials[index + 1] - redials[index] < delayMs,
			);
			expect(tooSoon).toEqual([]);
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
				broker: natsBroker({ servers: [proxy.url], replicas: 1 }),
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
				const { topic, token } = uniqueTopic();
				const flume = heldFlume(proxy, topic);
				const held = proxy.stallOn(token);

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
				const { topic, token } = uniqueTopic();
				const flume = heldFlume(proxy, topic);
				const held = proxy.stallOn(token);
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
			const { topic, token } = uniqueTopic();
			const flume = heldFlume(proxy, topic);
			const held = proxy.stallOn(token);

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
				broker: natsBroker({ servers: [url], replicas: 1 }),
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
				broker: natsBroker({ servers: [brokerUrl()], replicas: 1 }),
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

		async function ordersRedriven(token: string) {
			const stream = `flume__${token}__redrive`;
			const { state } = await manager.streams.info(stream);
			const orders: unknown[] = [];
			for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
				const stored = await manager.streams.getMessage(stream, { seq });
				if (stored?.subject === `flume.r.${token}.billing.charge`)
					orders.push(orderIn(stored.data));
			}
			return orders.sort();
		}

		it.each(calls)(
			"ends a $name at the deadline set for the call",
			async ({ name, call }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, token } = uniqueTopic();
				await declared(topic);
				const operator = await startedFlume(proxy.url);
				const held = proxy.stallOn(`flume.p.${token}.billing.charge`);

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
				const { topic, token } = uniqueTopic();
				await declared(topic);
				const operator = await startedFlume(proxy.url);
				const held = proxy.stallOn(`flume.p.${token}.billing.charge`);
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

		it("leaves each message of a redrive cut after its first batch parked, redriven or both, and a rerun redrives the rest once each", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic, token } = uniqueTopic();
			await parkedOrders(topic, ["order-1", "order-2", "order-3"]);
			const observer = await startedFlume(brokerUrl());
			const operator = await startedFlume(proxy.url);
			await operator.redrive(topic.name, "charge", { limit: 1 });
			const held = proxy.stallOn(`MSG.DELETE.flume__${token}__park`);

			const cut = await operator
				.redrive(topic.name, "charge", { limit: 2, deadlineMs: 1_000 })
				.catch((error: unknown) => error);
			await held;
			const afterCut = {
				parked: await ordersParked(observer, topic),
				redriven: await ordersRedriven(token),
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
					redriven: await ordersRedriven(token),
				},
			}).toEqual({
				cut: expect.objectContaining({ constructor: DeadlineExceededError }),
				afterCut: {
					parked: ["order-2", "order-3"],
					redriven: ["order-1", "order-2"],
				},
				afterRerun: {
					parked: [],
					redriven: ["order-1", "order-2", "order-3"],
				},
			});
		});
	});

	describe("declare", () => {
		it("creates the record stream holding one entry per subject", async () => {
			await deleteRecordStream();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare({
				topics: [],
				subscriptions: [],
			});

			expect((await manager.streams.info("flume_topology")).config).toEqual(
				expect.objectContaining({
					subjects: ["flume_topology.>"],
					max_msgs_per_subject: 1,
				}),
			);
		});

		it("reads the server time from a record stream another writer created with other settings", async () => {
			await deleteRecordStream();
			await manager.streams.add({
				name: "flume_topology",
				subjects: ["flume_topology.>"],
				max_msgs_per_subject: 1,
				discard: DiscardPolicy.New,
				num_replicas: 1,
				allow_direct: true,
				description: "created by another writer",
			});
			const broker = await connectedBroker();

			const time = await broker.topology.serverTime();

			expect({
				time: Number.isSafeInteger(time),
				description: (await manager.streams.info("flume_topology")).config
					.description,
			}).toEqual({ time: true, description: "created by another writer" });
			await deleteRecordStream();
		});

		it("creates the topic's parking stream with a duplicate window of four of the longest leases", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				(await manager.streams.info(`flume__${token}__park`)).config,
			).toEqual(
				expect.objectContaining({
					subjects: [`flume.p.${token}.>`],
					duplicate_window: nanos(4 * MAX_LEASE_MS),
				}),
			);
		});

		it("creates the topic's redrive stream as a work queue with a duplicate window of four of the longest leases", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				(await manager.streams.info(`flume__${token}__redrive`)).config,
			).toEqual(
				expect.objectContaining({
					subjects: [`flume.r.${token}.>`],
					retention: RetentionPolicy.Workqueue,
					duplicate_window: nanos(4 * MAX_LEASE_MS),
				}),
			);
		});

		it.each([
			["record", () => "flume_topology"],
			["topic", (token: string) => `flume__${token}`],
			["parking", (token: string) => `flume__${token}__park`],
			["redrive", (token: string) => `flume__${token}__redrive`],
		])("creates the %s stream without direct reads", async (_, streamOf) => {
			const { topic, token } = uniqueTopic();
			await deleteRecordStream();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				(await manager.streams.info(streamOf(token))).config.allow_direct,
			).toBe(false);
		});

		it("creates the subscription's redrive consumer on its own redrive subject, from the start", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic);

			await new Declarer(broker.topology).declare(declared);

			expect(
				(
					await manager.consumers.info(
						`flume__${token}__redrive`,
						"shipping__label_print",
					)
				).config,
			).toEqual(
				expect.objectContaining({
					filter_subject: `flume.r.${token}.shipping.label_print`,
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(declared.subscriptions[0].leaseMs),
					deliver_policy: DeliverPolicy.All,
					max_deliver: -1,
					max_ack_pending: -1,
				}),
			);
		});

		it("counts a topic stream another writer created first with other settings as created", async () => {
			const { topic, token } = uniqueTopic();
			const { topics } = declaration(topic);
			const broker = await connectedBroker();
			await manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				retention: RetentionPolicy.Limits,
			});

			await broker.topology.createTopic(topics[0]);

			expect((await manager.streams.info(`flume__${token}`)).config).toEqual(
				expect.objectContaining({ retention: RetentionPolicy.Limits }),
			);
		});

		it("counts a position another writer created first with other settings as created", async () => {
			const { topic, token } = uniqueTopic();
			const { topics, subscriptions } = declaration(topic);
			const broker = await connectedBroker();
			await broker.topology.createTopic(topics[0]);
			await manager.consumers.add(`flume__${token}`, {
				durable_name: "shipping__label_print",
				ack_policy: AckPolicy.Explicit,
				ack_wait: nanos(5_000),
			});

			await broker.topology.createPosition(subscriptions[0], "new");

			expect(
				(
					await manager.consumers.info(
						`flume__${token}`,
						"shipping__label_print",
					)
				).config.ack_wait,
			).toBe(nanos(5_000));
		});

		it("creates the topic stream with interest retention on its subject", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect((await manager.streams.info(`flume__${token}`)).config).toEqual(
				expect.objectContaining({
					subjects: [`flume.t.${token}`],
					retention: RetentionPolicy.Interest,
				}),
			);
		});

		it("creates a window topic's stream with limits retention and no age", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(
				declaration(topic, "shipping", Retention.window({ maxAgeMs: HOUR_MS })),
			);

			expect((await manager.streams.info(`flume__${token}`)).config).toEqual(
				expect.objectContaining({
					retention: RetentionPolicy.Limits,
					max_age: 0,
				}),
			);
		});

		it("creates a topic's stream with its deduplication window as the duplicate window", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare({
				topics: [
					new TopicDeclaration({
						topic,
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
						deduplicationWindowMs: 300_000,
					}),
				],
				subscriptions: [],
			});

			expect(
				(await manager.streams.info(`flume__${token}`)).config.duplicate_window,
			).toBe(nanos(300_000));
		});

		it("sets a reconciled deduplication window as the duplicate window of the topic's stream", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));

			await new Declarer(broker.topology).reconcile({
				topics: [
					new TopicDeclaration({
						topic,
						owner: "billing",
						retention: Retention.untilAcknowledged({ maxAgeMs: HOUR_MS }),
						deduplicationWindowMs: 300_000,
					}),
				],
				subscriptions: [],
			});

			expect(
				(await manager.streams.info(`flume__${token}`)).config.duplicate_window,
			).toBe(nanos(300_000));
		});

		it("sets a reconciled lease as the ack wait of the subscription's consumers on the topic's and the redrive stream", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			const [{ namespace, name, handler, retry, delivery }] =
				declared.subscriptions;

			await new Declarer(broker.topology).reconcile({
				topics: declared.topics,
				subscriptions: [
					new Subscription({
						topic,
						namespace,
						name,
						handler,
						retry,
						delivery,
						leaseMs: 60_000,
					}),
				],
			});

			const consumers = await Promise.all(
				[`flume__${token}`, `flume__${token}__redrive`].map((stream) =>
					manager.consumers.info(stream, "shipping__label_print"),
				),
			);
			expect(consumers.map(({ config }) => config.ack_wait)).toEqual([
				nanos(60_000),
				nanos(60_000),
			]);
		});

		it("creates the competing consumer at new messages with the lease as its ack wait and no cap on unacknowledged deliveries", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				(
					await manager.consumers.info(
						`flume__${token}`,
						"shipping__label_print",
					)
				).config,
			).toEqual(
				expect.objectContaining({
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(30_000),
					deliver_policy: DeliverPolicy.New,
					max_deliver: -1,
					max_ack_pending: -1,
				}),
			);
		});

		it("creates a retained start's consumer at the oldest message", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			const { topics, subscriptions } = declaration(
				topic,
				"shipping",
				Retention.window({ maxAgeMs: HOUR_MS }),
			);
			await broker.topology.createTopic(topics[0]);

			await broker.topology.createPosition(subscriptions[0], "retained");

			expect(
				(
					await manager.consumers.info(
						`flume__${token}`,
						"shipping__label_print",
					)
				).config,
			).toEqual(expect.objectContaining({ deliver_policy: DeliverPolicy.All }));
		});

		it("creates every consumer with explicit acknowledgement, whatever its start", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			const window = Retention.window({ maxAgeMs: HOUR_MS });
			const { topics, subscriptions } = declaration(topic, "shipping", window);
			const [billing] = declaration(topic, "billing", window).subscriptions;
			await broker.topology.createTopic(topics[0]);

			await broker.topology.createPosition(subscriptions[0], "new");
			await broker.topology.createPosition(billing, "retained");

			const consumers = await manager.consumers.list(`flume__${token}`).next();
			expect(
				consumers.map(({ name, config }) => [name, config.ack_policy]).sort(),
			).toEqual([
				["billing__label_print", AckPolicy.Explicit],
				["shipping__label_print", AckPolicy.Explicit],
			]);
		});

		it("writes each record entry at the server time of the first declaration", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker(new FakeClock());
			await new Declarer(broker.topology).declare({
				topics: [],
				subscriptions: [],
			});
			const before = await serverTimeMs();

			await new Declarer(broker.topology).declare(declaration(topic));

			const after = await serverTimeMs();
			const topicEntry = await entry(`flume_topology.topic.${token}`);
			const subscriptionEntry = await entry(
				`flume_topology.sub.${token}.shipping.label_print`,
			);
			expect(topicEntry.value).toEqual({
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
			expect(subscriptionEntry.value).toEqual({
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
			expect(topicEntry.value.declaredAt).toBeWithin(before, after + 1);
			expect(subscriptionEntry.value.declaredAt).toBeWithin(before, after + 1);
		});

		it("keeps the entries a later declaration finds", async () => {
			const { topic, token } = uniqueTopic();
			const first = await connectedBroker();
			await new Declarer(first.topology).declare(declaration(topic));
			const firstEntry = await entry(`flume_topology.topic.${token}`);
			const second = await connectedBroker();

			await new Declarer(second.topology).declare(declaration(topic));

			expect(await entry(`flume_topology.topic.${token}`)).toEqual(firstEntry);
		});

		describe("when every name is as long as its limit allows", () => {
			function longestNames(delivery: DeliveryMode = DeliveryMode.Competing) {
				const id = random.id();
				const topic = new Topic(
					`${"t".repeat(MAX_TOPIC_NAME_LENGTH - id.length - 1)}.${id}`,
				);
				const namespace = "n".repeat(MAX_PART_NAME_LENGTH);
				const name = "s".repeat(MAX_PART_NAME_LENGTH);
				return {
					topic,
					token: topic.name.replaceAll(".", "_"),
					subscription: new Subscription({
						topic,
						namespace,
						name,
						handler: new RecordingHandler(),
						retry: new RetryPolicy({ maxAttempts: 3 }),
						delivery,
					}),
					consumer: `${namespace}__${name}`,
				};
			}

			it("creates the topic stream and the competing consumer on the file store", async () => {
				const { topic, token, subscription, consumer } = longestNames();
				const broker = await connectedBroker();

				await new Declarer(broker.topology).declare({
					topics: declaration(topic).topics,
					subscriptions: [subscription],
				});

				const stream = await manager.streams.info(`flume__${token}`);
				const position = await manager.consumers.info(
					`flume__${token}`,
					consumer,
				);
				expect({
					stream: [stream.config.name.length, stream.config.storage],
					consumer: [position.name.length, position.config.ack_policy],
				}).toEqual({
					stream: [135, StorageType.File],
					consumer: [130, AckPolicy.Explicit],
				});
			});

			it("creates the 151-character broadcast consumer of one instance", async () => {
				const { topic, token, subscription } = longestNames(
					DeliveryMode.Broadcast,
				);
				const broker = await connectedBroker();
				await broker.topology.createTopic(declaration(topic).topics[0]);

				await broker.topology.createPosition(subscription, "new");

				const consumers = await manager.consumers
					.list(`flume__${token}`)
					.next();
				expect(consumers.map((consumer) => consumer.name.length)).toEqual([
					151,
				]);
			});

			it("leaves the file store room for the 144-character redrive stream and its consumer", async () => {
				const { token, consumer } = longestNames();
				const redrive = `flume__${token}__redrive`;

				await manager.streams.add({
					name: redrive,
					subjects: [`flume.r.${token}.>`],
					storage: StorageType.File,
				});
				await manager.consumers.add(redrive, {
					durable_name: consumer,
					ack_policy: AckPolicy.Explicit,
				});

				const stream = await manager.streams.info(redrive);
				expect([
					stream.config.name.length,
					stream.config.storage,
					stream.state.consumer_count,
				]).toEqual([144, StorageType.File, 1]);
			});
		});
	});

	describe("when a topic's parking stream was deleted outside flume", () => {
		async function parkingDeleted(test: TestTopic) {
			const broker = await connectedBroker();
			const declared = declaration(test.topic);
			await new Declarer(broker.topology).declare(declared);
			await manager.streams.delete(`flume__${test.token}__park`);

			return { store: broker.topology, sub: declared.subscriptions[0] };
		}

		it("finds the position absent with its parking lost", async () => {
			const { store, sub } = await parkingDeleted(uniqueTopic());

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["parking"] });
		});

		it("finds both its messages and its parking lost when its consumer went too", async () => {
			const test = uniqueTopic();
			const { store, sub } = await parkingDeleted(test);
			await manager.consumers.delete(
				`flume__${test.token}`,
				"shipping__label_print",
			);

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({
				kind: "absent",
				lost: ["messages", "parking"],
			});
		});

		it("creates the parking stream again and keeps what the consumer has to deliver", async () => {
			const test = uniqueTopic();
			const { store, sub } = await parkingDeleted(test);
			await jetstream(inspector).publish(
				`flume.t.${test.token}`,
				new Uint8Array([1]),
			);

			await store.createPosition(sub, "new");

			expect([
				(await manager.streams.info(`flume__${test.token}__park`)).config
					.subjects,
				(
					await manager.consumers.info(
						`flume__${test.token}`,
						"shipping__label_print",
					)
				).num_pending,
			]).toEqual([[`flume.p.${test.token}.>`], 1]);
		});
	});

	describe("when a subscription's redrive route was deleted outside flume", () => {
		async function declared(test: TestTopic) {
			const broker = await connectedBroker();
			const declared = declaration(test.topic);
			await new Declarer(broker.topology).declare(declared);

			return { store: broker.topology, sub: declared.subscriptions[0] };
		}

		it("finds the position absent when its consumer was deleted", async () => {
			const test = uniqueTopic();
			const { store, sub } = await declared(test);
			await manager.consumers.delete(
				`flume__${test.token}__redrive`,
				"shipping__label_print",
			);

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["messages"] });
		});

		it("finds the position absent when its stream was deleted", async () => {
			const test = uniqueTopic();
			const { store, sub } = await declared(test);
			await manager.streams.delete(`flume__${test.token}__redrive`);

			const position = await store.inspectPosition(sub);

			expect(position).toEqual({ kind: "absent", lost: ["messages"] });
		});

		it("creates the consumer again with what the route held while it was missing", async () => {
			const test = uniqueTopic();
			const { store, sub } = await declared(test);
			await manager.consumers.delete(
				`flume__${test.token}__redrive`,
				"shipping__label_print",
			);
			await jetstream(inspector).publish(
				`flume.r.${test.token}.shipping.label_print`,
				new Uint8Array([1]),
			);

			await store.createPosition(sub, "new");

			expect(
				(
					await manager.consumers.info(
						`flume__${test.token}__redrive`,
						"shipping__label_print",
					)
				).num_pending,
			).toBe(1);
		});
	});

	describe("retire", () => {
		/** Stores one message on the subject of each named shipping subscription under the topic's `kind` of stream. */
		async function storedOn(
			token: string,
			kind: "p" | "r",
			names: readonly string[],
		) {
			const js = jetstream(inspector);
			await Promise.all(
				names.map((name) =>
					js.publish(
						`flume.${kind}.${token}.shipping.${name}`,
						new Uint8Array([1]),
					),
				),
			);
		}

		it("purges a retired subscription's parked messages and keeps its siblings'", async () => {
			const { topic, token } = uniqueTopic();
			const declarer = new Declarer((await connectedBroker()).topology);
			await declarer.declare(declaration(topic));
			await storedOn(token, "p", ["label_print", "label_void"]);

			await declarer.retire(
				new SubscriptionAddress({
					topic,
					namespace: "shipping",
					name: "label.print",
				}),
			);

			const { state } = await manager.streams.info(`flume__${token}__park`, {
				subjects_filter: ">",
			});
			expect(state.subjects).toEqual({
				[`flume.p.${token}.shipping.label_void`]: 1,
			});
		});

		it("deletes a retired subscription's redrive consumer and purges its redrive subject, keeping its siblings'", async () => {
			const { topic, token } = uniqueTopic();
			const declarer = new Declarer((await connectedBroker()).topology);
			await declarer.declare(declaration(topic));
			await storedOn(token, "r", ["label_print", "label_void"]);

			await declarer.retire(
				new SubscriptionAddress({
					topic,
					namespace: "shipping",
					name: "label.print",
				}),
			);

			const { state } = await manager.streams.info(`flume__${token}__redrive`, {
				subjects_filter: ">",
			});
			const consumers = await manager.consumers
				.list(`flume__${token}__redrive`)
				.next();
			expect([state.subjects, consumers]).toEqual([
				{ [`flume.r.${token}.shipping.label_void`]: 1 },
				[],
			]);
		});

		it("deletes a retired topic's redrive stream", async () => {
			const { topic, token } = uniqueTopic();
			const declarer = new Declarer((await connectedBroker()).topology);
			await declarer.declare(declaration(topic));
			await declarer.retire(
				new SubscriptionAddress({
					topic,
					namespace: "shipping",
					name: "label.print",
				}),
			);

			await declarer.retireTopic(topic, "billing");

			const missing = await manager.streams
				.info(`flume__${token}__redrive`)
				.then(
					() => undefined,
					(error: unknown) => error,
				);
			expect(missing).toBeInstanceOf(JetStreamApiError);
		});

		it("deletes a retired topic's parking stream", async () => {
			const { topic, token } = uniqueTopic();
			const declarer = new Declarer((await connectedBroker()).topology);
			await declarer.declare(declaration(topic));
			await declarer.retire(
				new SubscriptionAddress({
					topic,
					namespace: "shipping",
					name: "label.print",
				}),
			);

			await declarer.retireTopic(topic, "billing");

			const missing = await manager.streams.info(`flume__${token}__park`).then(
				() => undefined,
				(error: unknown) => error,
			);
			expect(missing).toBeInstanceOf(JetStreamApiError);
		});

		it.each([
			["gap record", gapRecordSubject],
			["losses", lossRecordSubject],
		])("deletes a retired topic's %s", async (_, recordSubject) => {
			const { topic } = uniqueTopic();
			const declarer = new Declarer((await connectedBroker()).topology);
			await declarer.declare(declaration(topic));
			await declarer.retire(
				new SubscriptionAddress({
					topic,
					namespace: "shipping",
					name: "label.print",
				}),
			);
			await jetstream(inspector).publish(
				recordSubject(topic),
				new Uint8Array([1]),
			);

			await declarer.retireTopic(topic, "billing");

			expect(
				await manager.streams.getMessage(TOPOLOGY_STREAM, {
					last_by_subj: recordSubject(topic),
				}),
			).toBeNull();
		});
	});

	describe("entry read", () => {
		it("refuses as permission when its user may not read the entry, keeping the server's error", async () => {
			const broker = await connectedAs("noentry");

			const refusal = await broker.topology
				.readEntry({ kind: "topic", topic: uniqueTopic().topic })
				.then(
					() => "read",
					(error: unknown) => error,
				);

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: expect.any(Error),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(new SystemClock(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await broker.topology
				.readEntry({ kind: "topic", topic: uniqueTopic().topic })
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

	describe("parking listing", () => {
		function labelPrintOf(topic: Topic): SubscriptionAddress {
			return new SubscriptionAddress({
				topic,
				namespace: "shipping",
				name: "label.print",
			});
		}

		async function listing(
			broker: Broker,
			subscription: SubscriptionAddress,
			page: ParkingPage,
		): Promise<unknown> {
			return broker.parking
				.list(subscription, page, new AbortController().signal)
				.catch((error: unknown) => error);
		}

		async function parked({
			subject,
			frame,
		}: {
			readonly subject: string;
			readonly frame: string;
		}): Promise<string> {
			const ack = await jetstream(inspector).publish(subject, frame);
			return String(ack.seq);
		}

		it("lists a page of the subscription's entries oldest first after a listed position, each at its sequence, skipping a sibling's", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));
			const own = `flume.p.${token}.shipping.label_print`;
			const sibling = `flume.p.${token}.shipping.label_void`;
			const first = await parked({ subject: own, frame: "first" });
			await parked({ subject: sibling, frame: "sibling" });
			const second = await parked({ subject: own, frame: "second" });
			await parked({ subject: sibling, frame: "sibling" });
			const third = await parked({ subject: own, frame: "third" });
			await parked({ subject: own, frame: "fourth" });

			const page = await listing(broker, labelPrintOf(topic), {
				limit: 2,
				after: first,
			});

			expect(page).toEqual([
				{
					kind: "frame",
					position: second,
					frame: new TextEncoder().encode("second"),
				},
				{
					kind: "frame",
					position: third,
					frame: new TextEncoder().encode("third"),
				},
			]);
		});

		it("lists nothing for a topic with no parking stream", async () => {
			const broker = await connectedBroker();

			const page = await listing(broker, labelPrintOf(uniqueTopic().topic), {
				limit: 10,
			});

			expect(page).toEqual([]);
		});

		it("lists the entries of a parking stream another writer created without direct reads", async () => {
			const { topic, token } = uniqueTopic();
			await manager.streams.add({
				name: `flume__${token}__park`,
				subjects: [`flume.p.${token}.>`],
				allow_direct: false,
			});
			const broker = await connectedBroker();
			const position = await parked({
				subject: `flume.p.${token}.shipping.label_print`,
				frame: "parked",
			});

			const page = await listing(broker, labelPrintOf(topic), { limit: 10 });

			expect(page).toEqual([
				{
					kind: "frame",
					position,
					frame: new TextEncoder().encode("parked"),
				},
			]);
		});

		it("rejects with its signal's reason once the signal aborts, reading no further", async () => {
			const { topic } = uniqueTopic();
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));
			const reason = new Error("the operator cancelled the listing");

			const refusal = await broker.parking
				.list(labelPrintOf(topic), { limit: 10 }, AbortSignal.abort(reason))
				.catch((error: unknown) => error);

			expect(refusal).toBe(reason);
		});

		it.each([
			["not a sequence", "next"],
			["zero", "0"],
			["a sequence with a leading zero", "01"],
			["a sequence whose successor the client cannot read", "9007199254740991"],
		])("refuses an after that is %s", async (_, after) => {
			const broker = await connectedBroker();

			const refusal = await listing(broker, labelPrintOf(uniqueTopic().topic), {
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

		it("refuses as permission when its user may not read the parking stream, keeping the server's error", async () => {
			const { topic } = uniqueTopic();
			await new Declarer((await connectedBroker()).topology).declare(
				declaration(topic),
			);
			const broker = await connectedAs("noparking");

			const refusal = await listing(broker, labelPrintOf(topic), {
				limit: 10,
			});

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: expect.any(Error),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(new SystemClock(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await listing(broker, labelPrintOf(uniqueTopic().topic), {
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

	describe("parking redrive", () => {
		const frameMover: RedriveRules = {
			admit: () => {},
			choose: (entry) =>
				entry.kind === "frame"
					? { kind: "move", envelope: entry.frame }
					: { kind: "skip" },
		};

		function labelPrintOf(topic: Topic): SubscriptionAddress {
			return new SubscriptionAddress({
				topic,
				namespace: "shipping",
				name: "label.print",
			});
		}

		async function declared(
			clock: Clock = systemClock,
		): Promise<TestTopic & { broker: Broker }> {
			const test = uniqueTopic();
			const broker = await connectedBroker(clock);
			await new Declarer(broker.topology).declare(declaration(test.topic));
			return { ...test, broker };
		}

		async function parked(token: string, ...frames: string[]): Promise<void> {
			for (const frame of frames)
				await jetstream(inspector).publish(
					`flume.p.${token}.shipping.label_print`,
					frame,
				);
		}

		async function redriving(
			broker: Broker,
			topic: Topic,
			page: ParkingPage,
			rules: RedriveRules = frameMover,
		): Promise<unknown> {
			return broker.parking
				.redrive(labelPrintOf(topic), page, rules, new AbortController().signal)
				.catch((error: unknown) => error);
		}

		async function onSubject({
			stream,
			subject,
		}: {
			readonly stream: string;
			readonly subject: string;
		}): Promise<string[]> {
			const { state } = await manager.streams.info(stream);
			if (state.messages === 0) return [];

			const frames: string[] = [];
			for (let seq = state.first_seq; seq <= state.last_seq; seq++) {
				const stored = await manager.streams.getMessage(stream, { seq });
				if (stored?.subject === subject) frames.push(stored.string());
			}
			return frames;
		}

		function stillParked(token: string, name = "label_print") {
			return onSubject({
				stream: `flume__${token}__park`,
				subject: `flume.p.${token}.shipping.${name}`,
			});
		}

		function redriven(token: string) {
			return onSubject({
				stream: `flume__${token}__redrive`,
				subject: `flume.r.${token}.shipping.label_print`,
			});
		}

		/** Redrives the label printer's parking two entries a page until a page moves and skips nothing, and returns how many entries it moved. */
		async function movedUntilEmpty(
			broker: Broker,
			topic: Topic,
		): Promise<number> {
			let total = 0;
			for (;;) {
				const outcome = await broker.parking.redrive(
					labelPrintOf(topic),
					{ limit: 2 },
					frameMover,
					new AbortController().signal,
				);
				if (outcome.moved === 0 && outcome.skipped.length === 0) return total;
				total += outcome.moved;
			}
		}

		it("moves the page's chosen entries oldest first onto the subscription's redrive subject and deletes them from its parking", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first", "second", "third");
			const [, second] = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 2 },
				new AbortController().signal,
			);

			const outcome = await redriving(broker, topic, { limit: 2 });

			expect({
				outcome,
				redriven: await redriven(token),
				parked: await stillParked(token),
			}).toEqual({
				outcome: { moved: 2, skipped: [], last: second.position },
				redriven: ["first", "second"],
				parked: ["third"],
			});
		});

		it("leaves a sibling subscription's parked entries in place", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			await jetstream(inspector).publish(
				`flume.p.${token}.shipping.label_void`,
				"sibling",
			);

			await redriving(broker, topic, { limit: 10 });

			expect(await stillParked(token, "label_void")).toEqual(["sibling"]);
		});

		it("leaves an entry its rules skip parked and returns it", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "poison", "healthy");
			const [, healthy] = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 2 },
				new AbortController().signal,
			);

			const outcome = await redriving(
				broker,
				topic,
				{ limit: 10 },
				{
					admit: () => {},
					choose: (entry) =>
						entry.kind === "frame" &&
						new TextDecoder().decode(entry.frame) === "healthy"
							? { kind: "move", envelope: entry.frame }
							: { kind: "skip" },
				},
			);

			expect({ outcome, parked: await stillParked(token) }).toEqual({
				outcome: {
					moved: 1,
					skipped: [
						expect.objectContaining({
							kind: "frame",
							frame: new TextEncoder().encode("poison"),
						}),
					],
					last: healthy.position,
				},
				parked: ["poison"],
			});
		});

		it("starts after the listed position it is given", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first", "second", "third");
			const [first] = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 1 },
				new AbortController().signal,
			);

			await redriving(broker, topic, { limit: 1, after: first.position });

			expect({
				redriven: await redriven(token),
				parked: await stillParked(token),
			}).toEqual({ redriven: ["second"], parked: ["first", "third"] });
		});

		it("checks its rules against the subscription's record entries as the server holds them", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			const checked: RedrivenEntries[] = [];

			await redriving(
				broker,
				topic,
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
					topic: await broker.topology.readEntry({ kind: "topic", topic }),
					subscription: await broker.topology.readEntry({
						kind: "subscription",
						subscription: labelPrintOf(topic),
					}),
				},
			]);
		});

		it("moves nothing when its rules refuse the entries, rejecting with their refusal", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			const refused = new Error("retired");

			const refusal = await redriving(
				broker,
				topic,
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
				redriven: await redriven(token),
				parked: await stillParked(token),
			}).toEqual({ refusal: refused, redriven: [], parked: ["first"] });
		});

		it("moves each entry once while other brokers redrive the same parking", async () => {
			const { topic, token } = await declared();
			const frames = Array.from({ length: 30 }, (_, i) => `frame ${i}`);
			await parked(token, ...frames);
			const brokers = await Promise.all([1, 2, 3].map(() => connectedBroker()));

			const moved = await Promise.all(
				brokers.map((broker) => movedUntilEmpty(broker, topic)),
			);

			expect({
				moved: moved.reduce((sum, count) => sum + count, 0),
				redriven: (await redriven(token)).toSorted(),
				parked: await stillParked(token),
			}).toEqual({
				moved: frames.length,
				redriven: frames.toSorted(),
				parked: [],
			});
		});

		it("deletes an entry an interrupted redrive already sent without sending it again", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			const park = `flume__${token}__park`;
			const [entry] = await broker.parking.list(
				labelPrintOf(topic),
				{ limit: 1 },
				new AbortController().signal,
			);
			const parkedAt = await storedAtMs(manager, park, Number(entry.position));
			await jetstream(inspector).publish(
				`flume.r.${token}.shipping.label_print`,
				"first",
				{ msgID: `redrive:${park}@${parkedAt}:${entry.position}` },
			);

			const outcome = await redriving(broker, topic, { limit: 10 });

			expect({
				outcome,
				redriven: await redriven(token),
				parked: await stillParked(token),
			}).toEqual({
				outcome: { moved: 0, skipped: [], last: entry.position },
				redriven: ["first"],
				parked: [],
			});
		});

		it("moves an entry another redrive is still sending once the server has decided on it", async () => {
			const clock = new FakeClock();
			const { topic, token, broker } = await declared(clock);
			await parked(token, "first");
			const { config } = await manager.streams.info(`flume__${token}__redrive`);
			await manager.streams.delete(config.name);
			const answers = await inProcessAnswers(
				`flume.r.${token}.shipping.label_print`,
			);
			const idle = clock.pendingTimers;

			const moving = redriving(broker, topic, { limit: 10 });
			await pollUntil(
				"the broker waits to repeat the send",
				() => clock.pendingTimers > idle,
				5_000,
				systemClock,
			);
			await answers[Symbol.asyncDispose]();
			await manager.streams.add(config);
			clock.advance(2 * IN_PROCESS_RETRY_DELAY_MS);

			expect({
				outcome: await moving,
				redriven: await redriven(token),
				parked: await stillParked(token),
			}).toEqual({
				outcome: { moved: 1, skipped: [], last: "1" },
				redriven: ["first"],
				parked: [],
			});
		});

		it("refuses an entry another redrive is still sending after 10 s, leaving it parked", async () => {
			const clock = new FakeClock();
			const { topic, token, broker } = await declared(clock);
			await parked(token, "first");
			await manager.streams.delete(`flume__${token}__redrive`);
			await using _ = await inProcessAnswers(
				`flume.r.${token}.shipping.label_print`,
			);
			const idle = clock.pendingTimers;

			const refusal = redriving(broker, topic, { limit: 10 });
			await pollUntil(
				"the broker waits to repeat the send",
				() => clock.pendingTimers > idle,
				5_000,
				systemClock,
			);
			clock.advance(PUBLISH_REQUEST_TIMEOUT_MS);

			expect({
				refusal: await refusal,
				parked: await stillParked(token),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
				}),
				parked: ["first"],
			});
		});

		it("refuses an entry whose repeated send the server never answers, leaving it parked", async () => {
			const clock = new FakeClock();
			const { topic, token, broker } = await declared(clock);
			await parked(token, "first");
			await manager.streams.delete(`flume__${token}__redrive`);
			await using answers = await inProcessAnswers(
				`flume.r.${token}.shipping.label_print`,
			);
			const idle = clock.pendingTimers;
			const refusal = redriving(broker, topic, { limit: 10 });
			await pollUntil(
				"the broker waits to repeat the send",
				() => clock.pendingTimers > idle,
				5_000,
				systemClock,
			);

			answers.silence();
			clock.advance(PUBLISH_REQUEST_TIMEOUT_MS - 200);

			expect({
				refusal: await refusal,
				parked: await stillParked(token),
			}).toEqual({
				refusal: expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
				}),
				parked: ["first"],
			});
		});

		it("refuses an entry while no server answers for the redrive stream, leaving it parked", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			await manager.streams.delete(`flume__${token}__redrive`);
			await manager.streams.add({
				name: `flume__${token}__redrive`,
				subjects: [`unanswered.${token}`],
			});

			const refusal = await redriving(broker, topic, { limit: 10 });

			expect({ refusal, parked: await stillParked(token) }).toEqual({
				refusal: expect.objectContaining({
					constructor: TopologyWriteRefusedError,
					reason: "unavailable",
				}),
				parked: ["first"],
			});
		});

		it("rejects as lost when the redrive stream was deleted outside flume, leaving the page parked", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			await manager.streams.delete(`flume__${token}__redrive`);

			const refusal = await redriving(broker, topic, { limit: 10 });

			expect({ refusal, parked: await stillParked(token) }).toEqual({
				refusal: expect.objectContaining({ constructor: TopologyLostError }),
				parked: ["first"],
			});
		});

		it("asks for the record entries no more once its signal aborts, when the server left the last read unanswered", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const { topic } = await declared();
			const clock = new FakeClock();
			const broker = await connectedBroker(clock, proxy.url);
			const idle = clock.pendingTimers;
			const caller = new AbortController();
			const reason = new Error("the operator cancelled the redrive");
			const reading = proxy.stallOn(TOPOLOGY_STREAM);
			const refusal = broker.parking
				.redrive(labelPrintOf(topic), { limit: 10 }, frameMover, caller.signal)
				.catch((error: unknown) => error);
			await reading;
			await pollUntil(
				"the broker waits to repeat the read",
				() => clock.pendingTimers > idle,
				10_000,
				systemClock,
			);

			caller.abort(reason);

			expect({
				refusal: await refusal,
				waiting: clock.pendingTimers - idle,
			}).toEqual({ refusal: reason, waiting: 0 });
		});

		it("rejects with its signal's reason once the signal aborts, moving nothing", async () => {
			const { topic, token, broker } = await declared();
			await parked(token, "first");
			const reason = new Error("the operator cancelled the redrive");

			const refusal = await broker.parking
				.redrive(
					labelPrintOf(topic),
					{ limit: 10 },
					frameMover,
					AbortSignal.abort(reason),
				)
				.catch((error: unknown) => error);

			expect({ refusal, parked: await stillParked(token) }).toEqual({
				refusal: reason,
				parked: ["first"],
			});
		});

		it("refuses an after that is not a sequence", async () => {
			const broker = await connectedBroker();

			const refusal = await redriving(broker, uniqueTopic().topic, {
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
			const { topic } = await declared();
			const broker = await connectedAs("noparking");

			const refusal = await redriving(broker, topic, { limit: 10 });

			expect(refusal).toEqual(
				expect.objectContaining({
					constructor: TopologyReadRefusedError,
					reason: "permission",
					cause: expect.any(Error),
				}),
			);
		});

		it("refuses as disconnected while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const broker = await connectedBroker(new SystemClock(), proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"the broker reads disconnected",
				() => !broker.connected,
				5_000,
				systemClock,
			);

			const refusal = await redriving(broker, uniqueTopic().topic, {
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

	describe("topology", () => {
		it("reports the settings of a topic stream it created as declared", async () => {
			const { topic } = uniqueTopic();
			const { topics } = declaration(topic);
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "retention", declared: "interest", actual: "interest" },
					{ field: "discard", declared: "new", actual: "new" },
					{ field: "max_msgs", declared: -1, actual: -1 },
					{ field: "max_bytes", declared: -1, actual: -1 },
					{ field: "max_age", declared: 0, actual: 0 },
					{ field: "num_replicas", declared: 1, actual: 1 },
					{
						field: "duplicate_window",
						declared: nanos(120_000),
						actual: nanos(120_000),
					},
				],
			});
		});

		it("reports a MaxAge set outside flume on a topic stream it created", async () => {
			const { topic, token } = uniqueTopic();
			const { topics } = declaration(topic);
			const broker = await connectedBroker();
			await new Declarer(broker.topology).declare(declaration(topic));
			const { config } = await manager.streams.info(`flume__${token}`);
			await manager.streams.update(`flume__${token}`, {
				...config,
				max_age: nanos(HOUR_MS),
			});

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: expect.arrayContaining([
					{ field: "max_age", declared: 0, actual: nanos(HOUR_MS) },
				]),
			});
		});

		it("reports the settings a topic stream created elsewhere holds", async () => {
			const { topic, token } = uniqueTopic();
			const { topics } = declaration(topic);
			const broker = await connectedBroker();
			await manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				retention: RetentionPolicy.Limits,
				discard: DiscardPolicy.Old,
				max_msgs: 10,
				max_bytes: 1_000_000,
				max_age: nanos(HOUR_MS),
			});

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "retention", declared: "interest", actual: "limits" },
					{ field: "discard", declared: "new", actual: "old" },
					{ field: "max_msgs", declared: -1, actual: 10 },
					{ field: "max_bytes", declared: -1, actual: 1_000_000 },
					{ field: "max_age", declared: 0, actual: nanos(HOUR_MS) },
					{ field: "num_replicas", declared: 1, actual: 1 },
					{
						field: "duplicate_window",
						declared: nanos(120_000),
						actual: nanos(120_000),
					},
				],
			});
		});

		it("reports a topic stream created elsewhere with another replica count as drift", async () => {
			const { topic, token } = uniqueTopic();
			const { topics } = declaration(topic);
			const broker = await connectedBroker(new SystemClock(), brokerUrl(), 3);
			await manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				retention: RetentionPolicy.Interest,
				num_replicas: 1,
			});

			const resource = await broker.topology.inspectTopic(topics[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: expect.arrayContaining([
					{ field: "num_replicas", declared: 3, actual: 1 },
				]),
			});
		});

		it("reports the ack wait a consumer created elsewhere holds as its setting and its lease", async () => {
			const { topic, token } = uniqueTopic();
			const { subscriptions } = declaration(topic);
			const broker = await connectedBroker();
			await manager.streams.add({
				name: `flume__${token}`,
				subjects: [`flume.t.${token}`],
				retention: RetentionPolicy.Interest,
			});
			await manager.consumers.add(`flume__${token}`, {
				durable_name: "shipping__label_print",
				ack_policy: AckPolicy.Explicit,
				ack_wait: nanos(5_000),
			});
			await manager.streams.add({
				name: `flume__${token}__park`,
				subjects: [`flume.p.${token}.>`],
			});
			await manager.streams.add({
				name: `flume__${token}__redrive`,
				subjects: [`flume.r.${token}.>`],
				retention: RetentionPolicy.Workqueue,
			});
			await manager.consumers.add(`flume__${token}__redrive`, {
				durable_name: "shipping__label_print",
				filter_subject: `flume.r.${token}.shipping.label_print`,
				ack_policy: AckPolicy.Explicit,
			});

			const resource = await broker.topology.inspectPosition(subscriptions[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "ack_wait", declared: nanos(30_000), actual: nanos(5_000) },
					{ field: "max_ack_pending", declared: -1, actual: 1_000 },
					{
						field: "redrive.ack_wait",
						declared: nanos(30_000),
						actual: nanos(30_000),
					},
					{ field: "redrive.max_ack_pending", declared: -1, actual: 1_000 },
				],
				leaseMs: 5_000,
			});
		});

		it("governs by the redrive consumer's ack wait when it is the shorter, reporting it as its setting", async () => {
			const { topic, token } = uniqueTopic();
			const { topics, subscriptions } = declaration(topic);
			const broker = await connectedBroker();
			await broker.topology.createTopic(topics[0]);
			await manager.streams.add({
				name: `flume__${token}__redrive`,
				subjects: [`flume.r.${token}.>`],
				retention: RetentionPolicy.Workqueue,
			});
			await manager.consumers.add(`flume__${token}__redrive`, {
				durable_name: "shipping__label_print",
				filter_subject: `flume.r.${token}.shipping.label_print`,
				ack_policy: AckPolicy.Explicit,
				ack_wait: nanos(5_000),
				max_ack_pending: -1,
			});
			await broker.topology.createPosition(subscriptions[0], "new");

			const resource = await broker.topology.inspectPosition(subscriptions[0]);

			expect(resource).toEqual({
				kind: "present",
				settings: expect.arrayContaining([
					{
						field: "redrive.ack_wait",
						declared: nanos(30_000),
						actual: nanos(5_000),
					},
				]),
				leaseMs: 5_000,
			});
		});

		it("creates the instance's broadcast consumer at new messages, holding a delivery for a lease and kept for three leases once it stops reading", async () => {
			const { topic, token } = uniqueTopic();
			const sub = broadcastSubscription(topic, 12_000);
			const broker = await connectedBroker();
			await broker.topology.createTopic(declaration(topic).topics[0]);

			await broker.topology.createPosition(sub, "new");

			const [position] = await manager.consumers.list(`flume__${token}`).next();
			expect({
				deliverPolicy: position.config.deliver_policy,
				ackWait: position.config.ack_wait,
				inactiveThreshold: position.config.inactive_threshold,
			}).toEqual({
				deliverPolicy: DeliverPolicy.New,
				ackWait: nanos(sub.leaseMs),
				inactiveThreshold: nanos(3 * sub.leaseMs),
			});
		});

		it("creates no redrive route for a broadcast subscription", async () => {
			const { topic, token } = uniqueTopic();
			const sub = broadcastSubscription(topic);
			const broker = await connectedBroker();
			await broker.topology.createTopic(declaration(topic).topics[0]);

			await broker.topology.createPosition(sub, "new");

			expect(
				await manager.streams
					.info(`flume__${token}__redrive`)
					.catch(() => undefined),
			).toBeUndefined();
		});

		it("reports the ack wait the instance's broadcast consumer holds as its setting and its lease", async () => {
			const { topic, token } = uniqueTopic();
			const { topics } = declaration(topic);
			const sub = broadcastSubscription(topic);
			const broker = await connectedBroker();
			await broker.topology.createTopic(topics[0]);
			await broker.topology.createPosition(sub, "new");
			const [position] = await manager.consumers.list(`flume__${token}`).next();
			await manager.consumers.update(`flume__${token}`, position.name, {
				ack_wait: nanos(5_000),
			});

			const resource = await broker.topology.inspectPosition(sub);

			expect(resource).toEqual({
				kind: "present",
				settings: [
					{ field: "ack_wait", declared: nanos(30_000), actual: nanos(5_000) },
					{ field: "max_ack_pending", declared: -1, actual: -1 },
				],
				leaseMs: 5_000,
			});
		});

		it("creates the record stream and each topic stream with its replica count", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();

			await new Declarer(broker.topology).declare(declaration(topic));

			expect(
				await Promise.all(
					["flume_topology", `flume__${token}`].map(
						async (stream) =>
							(await manager.streams.info(stream)).config.num_replicas,
					),
				),
			).toEqual([1, 1]);
		});

		it.each([
			{
				stream: "the record stream",
				create: async (broker: Broker, _topic: Topic) => {
					await deleteRecordStream();
					return broker.topology.serverTime();
				},
			},
			{
				stream: "a topic stream",
				create: (broker: Broker, topic: Topic) =>
					broker.topology.createTopic(declaration(topic).topics[0]),
			},
		])(
			"asks the server for its replica count when it creates $stream",
			async ({ create }) => {
				const { topic } = uniqueTopic();
				const broker = natsBroker({ servers: [brokerUrl()], replicas: 3 })(
					createFlumeInstance({ clock: new SystemClock(), random }),
				);
				brokers.push(broker);
				await broker.connect(new AbortController().signal);

				const creating = await create(broker, topic).then(
					() => undefined,
					(error: unknown) => error,
				);

				expect(creating).toEqual(
					expect.objectContaining({
						constructor: JetStreamApiError,
						code: REPLICAS_NOT_SUPPORTED,
					}),
				);
			},
		);
	});

	describe("consume", () => {
		it("acknowledges a delivery on the server when it is acked", async () => {
			const { topic, token } = uniqueTopic();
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
			const pendingBefore = await ackPending(token);

			await msg.ack();

			expect([pendingBefore, await ackPending(token)]).toEqual([1, 0]);
		});

		it("acknowledges all 20 deliveries settled within one round trip, refusing none", async () => {
			const { topic, token } = uniqueTopic();
			const broker = await connectedBroker();
			const { topics } = declaration(topic);
			const subscription = new Subscription({
				topic,
				namespace: "shipping",
				name: "label.print",
				handler: new RecordingHandler(),
				retry: new RetryPolicy({ maxAttempts: 3 }),
				delivery: DeliveryMode.Competing,
				slots: 20,
			});
			await new Declarer(broker.topology).declare({
				topics,
				subscriptions: [subscription],
			});
			const delivered: DeliveredMessage[] = [];
			const allDelivered = Promise.withResolvers<void>();
			consumers.push(
				await consume(broker, subscription, async (msg) => {
					delivered.push(msg);
					if (delivered.length === 20) allDelivered.resolve();
				}),
			);
			await publishedEach(
				broker,
				topic,
				Array.from({ length: 20 }, (_, i) => i),
			);
			await allDelivered.promise;

			const settled = await Promise.allSettled(
				delivered.map((msg) => msg.ack()),
			);

			expect([
				settled.filter(({ status }) => status === "fulfilled").length,
				await ackPending(token),
			]).toEqual([20, 0]);
		});

		describe("when its redrive route holds a message", () => {
			async function redriven() {
				const { topic, token } = uniqueTopic();
				const broker = await connectedBroker();
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				await jetstream(inspector).publish(
					`flume.r.${token}.shipping.label_print`,
					new Uint8Array([9]),
				);
				return { topic, token, broker, sub: declared.subscriptions[0] };
			}

			async function redriveAckPending(token: string): Promise<number> {
				const info = await manager.consumers.info(
					`flume__${token}__redrive`,
					"shipping__label_print",
				);
				return info.num_ack_pending;
			}

			it("delivers it as a first attempt and acknowledges it on the redrive stream", async () => {
				const { token, broker, sub } = await redriven();
				const delivered = Promise.withResolvers<DeliveredMessage>();
				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);
				const msg = await delivered.promise;
				const pendingBefore = await redriveAckPending(token);

				await msg.ack();

				expect({
					deliveryCount: msg.deliveryCount,
					body: msg.body,
					pending: [pendingBefore, await redriveAckPending(token)],
				}).toEqual({
					deliveryCount: 1,
					body: new Uint8Array([9]),
					pending: [1, 0],
				});
			});

			it("delivers it before a message the topic stream holds", async () => {
				const { topic, broker, sub } = await redriven();
				await broker.publish(
					topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				const delivered: Uint8Array[] = [];

				consumers.push(
					await consume(broker, sub, async (msg) => {
						delivered.push(msg.body);
						await msg.ack();
					}),
				);
				await pollUntil(
					"both messages are delivered",
					() => delivered.length === 2,
					10_000,
					systemClock,
				);

				expect(delivered).toEqual([new Uint8Array([9]), new Uint8Array([1])]);
			});

			it("delivers the topic's messages without waiting while the redriven message waits out its retry delay", async () => {
				const { topic, broker, sub } = await redriven();
				const single = new Subscription({
					topic,
					namespace: sub.namespace,
					name: sub.name,
					handler: new RecordingHandler(),
					retry: new RetryPolicy({ maxAttempts: 3 }),
					delivery: DeliveryMode.Competing,
					slots: 1,
				});
				const delivered: Uint8Array[] = [];
				consumers.push(
					await consume(broker, single, async (msg) => {
						delivered.push(msg.body);
						if (msg.route === "redrive") await msg.nack(HOUR_MS);
						else await msg.ack();
					}),
				);
				await pollUntil(
					"the redriven message is delivered",
					() => delivered.length === 1,
					10_000,
					systemClock,
				);

				await publishedEach(broker, topic, [1, 2]);

				await pollUntil(
					"both topic messages are delivered",
					() => delivered.length === 3,
					3_000,
					systemClock,
				);
			});

			it("parks it under the redrive stream's position and acknowledges it there", async () => {
				const { token, broker, sub } = await redriven();
				const delivered = Promise.withResolvers<DeliveredMessage>();
				consumers.push(
					await consume(broker, sub, async (msg) => delivered.resolve(msg)),
				);
				const msg = await delivered.promise;
				const source = `flume__${token}__redrive`;
				const storedAt = await storedAtMs(manager, source, Number(msg.id));

				const hold = await msg.park(
					sub.parkingAddress(),
					new Uint8Array([7]),
					unbounded,
				);

				const parked = await manager.streams.getMessage(
					`flume__${token}__park`,
					{
						last_by_subj: `flume.p.${token}.shipping.label_print`,
					},
				);
				expect({
					hold,
					parkId: parked?.header.get("Nats-Msg-Id"),
					pending: await redriveAckPending(token),
				}).toEqual({
					hold: "held",
					parkId: `park:shipping:label.print:${source}@${storedAt}:${msg.id}`,
					pending: 0,
				});
			});
		});

		describe("when it parks a delivery", () => {
			const FRAME = new Uint8Array([0xff, 0xfe, 7]);

			async function held(broker?: Broker) {
				const { topic, token } = uniqueTopic();
				broker ??= await connectedBroker();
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
				const msg = await delivered.promise;
				const source = `flume__${token}`;
				const storedAt = await storedAtMs(manager, source, Number(msg.id));
				return {
					token,
					consumer,
					msg,
					destination: sub.parkingAddress(),
					parkId: `park:shipping:label.print:${source}@${storedAt}:${msg.id}`,
				};
			}

			async function parkedMessages(token: string) {
				const stream = `flume__${token}__park`;
				const { state } = await manager.streams.info(stream);
				if (state.messages === 0) return [];

				const last = await manager.streams.getMessage(stream, {
					last_by_subj: `flume.p.${token}.shipping.label_print`,
				});
				return [
					{
						count: state.messages,
						id: last?.header.get("Nats-Msg-Id"),
						data: last?.data,
					},
				];
			}

			it("stores its dead letter under its park id on the subscription's parking subject, then acknowledges it", async () => {
				const { token, msg, destination, parkId } = await held();

				const hold = await msg.park(destination, FRAME, unbounded);

				expect({
					hold,
					parked: await parkedMessages(token),
					pending: await ackPending(token),
				}).toEqual({
					hold: "held",
					parked: [{ count: 1, id: parkId, data: FRAME }],
					pending: 0,
				});
			});

			describe("when a park of it was stored before", () => {
				it("stores no second dead letter and acknowledges it", async () => {
					const { token, msg, destination, parkId } = await held();
					const earlier = new Uint8Array([9]);
					await jetstream(inspector).publish(
						`flume.p.${token}.shipping.label_print`,
						earlier,
						{
							msgID: parkId,
						},
					);

					const hold = await msg.park(destination, FRAME, unbounded);

					expect({
						hold,
						parked: await parkedMessages(token),
						pending: await ackPending(token),
					}).toEqual({
						hold: "held",
						parked: [{ count: 1, id: parkId, data: earlier }],
						pending: 0,
					});
				});
			});

			describe("when another stream took its parking subject", () => {
				it("stores nothing there and leaves it pending", async () => {
					const { token, msg, destination } = await held();
					await manager.streams.delete(`flume__${token}__park`);
					await manager.streams.add({
						name: `other_${token}`,
						subjects: [`flume.p.${token}.>`],
					});

					const parked = await msg
						.park(destination, FRAME, unbounded)
						.catch((e) => e);

					expect({
						parked,
						stored: (await manager.streams.info(`other_${token}`)).state
							.messages,
						pending: await ackPending(token),
					}).toEqual({
						parked: expect.any(Error),
						stored: 0,
						pending: 1,
					});
				});
			});

			describe("when its user may not publish to the parking subject", () => {
				it("fails the park with the server's permission error, stores nothing and leaves it pending", async () => {
					const { token, msg, destination } = await held(
						await connectedAs("nopark"),
					);

					const parked = await msg
						.park(destination, FRAME, unbounded)
						.catch((e) => e);

					expect({
						cause: parked?.cause,
						parked: await parkedMessages(token),
						pending: await ackPending(token),
					}).toEqual({
						cause: expect.objectContaining({
							message: expect.stringContaining("Permissions Violation"),
						}),
						parked: [],
						pending: 1,
					});
				});
			});

			describe("when its parking stream was deleted", () => {
				it("leaves it pending and ends the subscription as lost", async () => {
					const { token, consumer, msg, destination } = await held();
					await manager.streams.delete(`flume__${token}__park`);

					const parked = await msg
						.park(destination, FRAME, unbounded)
						.catch((e) => e);

					expect([
						parked,
						await ackPending(token),
						await consumer.lifetime.terminal,
					]).toEqual([
						expect.any(TopologyLostError),
						1,
						expect.objectContaining({
							status: "terminal",
							reason: "lost",
							cause: expect.any(TopologyLostError),
						}),
					]);
				});
			});
		});

		describe("when the server holds its reply to the consumer lookup", () => {
			it("ends the preparation with the signal's reason once it aborts", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, token } = uniqueTopic();
				const broker = await connectedBroker(new SystemClock(), proxy.url);
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const held = proxy.stallOn(token);
				const preparation = new AbortController();
				const reason = new Error("start deadline");
				const preparing = broker
					.prepare(
						declared.subscriptions[0],
						{
							leaseMs: declared.subscriptions[0].leaseMs,
							removesAcknowledged: false,
						},
						async () => {},
						preparation.signal,
					)
					.then(
						() => undefined,
						(error: unknown) => error,
					);
				await held;

				preparation.abort(reason);

				expect(await preparing).toBe(reason);
			});
		});

		describe("when its topic consumer is deleted before its first pull", () => {
			it("ends the subscription as lost", async () => {
				const broker = await connectedBroker();
				const { topic, token } = uniqueTopic();
				const declared = declaration(topic);
				await new Declarer(broker.topology).declare(declared);
				const sub = declared.subscriptions[0];
				const prepared = await broker.prepare(
					sub,
					{ leaseMs: sub.leaseMs, removesAcknowledged: false },
					async () => {},
				);
				consumers.push(prepared);
				await manager.consumers.delete(`flume__${token}`, consumerName(sub));

				await prepared.activate();

				expect(await prepared.lifetime.terminal).toEqual(
					expect.objectContaining({
						status: "terminal",
						reason: "lost",
						cause: expect.any(TopologyLostError),
					}),
				);
			});
		});

		describe("when the server refuses one subscription for good", () => {
			async function twoSubscriptions(broker: Broker) {
				const refused = uniqueTopic();
				const healthy = declaration(uniqueTopic().topic);
				const refusedDeclaration = declaration(refused.topic, "refused");
				await new Declarer(broker.topology).declare(refusedDeclaration);
				await new Declarer(broker.topology).declare(healthy);
				const refusedConsumer = await consume(
					broker,
					refusedDeclaration.subscriptions[0],
					async () => {},
				);
				const delivered = Promise.withResolvers<DeliveredMessage>();
				const healthyConsumer = await consume(
					broker,
					healthy.subscriptions[0],
					async (msg) => delivered.resolve(msg),
				);
				consumers.push(refusedConsumer, healthyConsumer);

				return {
					refusedStream: `flume__${refused.token}`,
					refusedConsumer,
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

			const lost = expect.objectContaining({
				status: "terminal",
				reason: "lost",
				cause: expect.any(TopologyLostError),
			});

			it("ends only the subscription whose consumer was deleted, as lost", async () => {
				const broker = await connectedBroker();
				const { refusedStream, refusedConsumer, healthyReceives } =
					await twoSubscriptions(broker);

				await manager.consumers.delete(refusedStream, "refused__label_print");

				expect([
					await refusedConsumer.lifetime.terminal,
					await healthyReceives(),
				]).toEqual([lost, [new Uint8Array([2]), "running"]]);
			});

			it("ends only the subscription whose redrive consumer was deleted, as lost", async () => {
				const broker = await connectedBroker();
				const { refusedStream, refusedConsumer, healthyReceives } =
					await twoSubscriptions(broker);

				await manager.consumers.delete(
					`${refusedStream}__redrive`,
					"refused__label_print",
				);

				expect([
					await refusedConsumer.lifetime.terminal,
					await healthyReceives(),
				]).toEqual([lost, [new Uint8Array([2]), "running"]]);
			});

			it("ends only the subscription whose redrive stream was deleted, as lost", async () => {
				const broker = await connectedBroker();
				const { refusedStream, refusedConsumer, healthyReceives } =
					await twoSubscriptions(broker);

				await manager.streams.delete(`${refusedStream}__redrive`);

				expect([
					await refusedConsumer.lifetime.terminal,
					await healthyReceives(),
				]).toEqual([lost, [new Uint8Array([2]), "running"]]);
			});

			it("ends only the subscription whose topic stream was deleted, as lost", async () => {
				const broker = await connectedBroker();
				const { refusedStream, refusedConsumer, healthyReceives } =
					await twoSubscriptions(broker);

				await manager.streams.delete(refusedStream);

				expect([
					await refusedConsumer.lifetime.terminal,
					await healthyReceives(),
				]).toEqual([lost, [new Uint8Array([2]), "running"]]);
			});

			it("ends only the subscription the server denies pulls to", async () => {
				const broker = natsBroker({
					servers: [brokerUrl()],
					replicas: 1,
					authenticator: asUser("nopull"),
				})(createFlumeInstance({ clock: new SystemClock(), random }));
				brokers.push(broker);
				await broker.connect(new AbortController().signal);
				const { refusedConsumer, healthyReceives } =
					await twoSubscriptions(broker);

				const outcome = await refusedConsumer.lifetime.terminal;

				expect([outcome, await healthyReceives()]).toEqual([
					expect.objectContaining({
						status: "terminal",
						cause: expect.any(PermissionViolationError),
					}),
					[new Uint8Array([2]), "running"],
				]);
			});
		});

		describe("when the server never answers one subscription's pulls", () => {
			it("reports each failed pull of that subscription and delivers again once the server answers", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const held = uniqueTopic();
				let dropping = true;
				proxy.filterConnections(() =>
					dropNatsPublishes(
						`$JS.API.CONSUMER.MSG.NEXT.flume__${held.token}.held__label_print`,
						() => dropping,
					),
				);
				const broker = await connectedBroker(new SystemClock(), proxy.url);
				const declared = declaration(held.topic, "held");
				await new Declarer(broker.topology).declare(declared);
				const received: Uint8Array[] = [];
				const consumer = await consume(
					broker,
					declared.subscriptions[0],
					async (msg) => {
						received.push(msg.body);
					},
				);
				consumers.push(consumer);
				const failures: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => failures.push(cause));
				await pollUntil(
					"a failed pull is reported",
					() => failures.length > 0,
					20_000,
					systemClock,
				);
				const whileUnanswered = consumer.lifetime.state.status;

				dropping = false;
				await broker.publish(
					held.topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await pollUntil(
					"the delivery arrives",
					() => received.length === 1,
					20_000,
					systemClock,
				);

				expect([
					failures[0],
					whileUnanswered,
					received,
					consumer.lifetime.state.status,
				]).toEqual([
					expect.any(TimeoutError),
					"running",
					[new Uint8Array([1])],
					"running",
				]);
			}, 45_000);

			it("reports each unanswered redrive pull as timed out and delivers again once the server answers", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const held = uniqueTopic();
				let dropping = true;
				proxy.filterConnections(() =>
					dropNatsPublishes(
						`$JS.API.CONSUMER.MSG.NEXT.flume__${held.token}__redrive.held__label_print`,
						() => dropping,
					),
				);
				const broker = await connectedBroker(new SystemClock(), proxy.url);
				const declared = declaration(held.topic, "held");
				await new Declarer(broker.topology).declare(declared);
				const received: Uint8Array[] = [];
				const consumer = await consume(
					broker,
					declared.subscriptions[0],
					async (msg) => {
						received.push(msg.body);
					},
				);
				consumers.push(consumer);
				const failures: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => failures.push(cause));
				await pollUntil(
					"a failed pull is reported",
					() => failures.length > 0,
					20_000,
					systemClock,
				);
				const whileUnanswered = consumer.lifetime.state.status;

				dropping = false;
				await broker.publish(
					held.topic,
					new Uint8Array([1]),
					new EventId({ producer: "billing", value: "e-1" }),
				);
				await pollUntil(
					"the delivery arrives",
					() => received.length === 1,
					20_000,
					systemClock,
				);

				expect([
					failures[0],
					whileUnanswered,
					received,
					consumer.lifetime.state.status,
				]).toEqual([
					expect.any(TimeoutError),
					"running",
					[new Uint8Array([1])],
					"running",
				]);
			}, 45_000);

			it("keeps delivering and settling the other subscription's messages", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const held = uniqueTopic();
				const healthy = uniqueTopic();
				proxy.filterConnections(() =>
					dropNatsPublishes(
						`$JS.API.CONSUMER.MSG.NEXT.flume__${held.token}.held__label_print`,
					),
				);
				const broker = await connectedBroker(new SystemClock(), proxy.url);
				const heldDeclaration = declaration(held.topic, "held");
				const healthyDeclaration = declaration(healthy.topic);
				await new Declarer(broker.topology).declare(heldDeclaration);
				await new Declarer(broker.topology).declare(healthyDeclaration);
				const heldConsumer = await consume(
					broker,
					heldDeclaration.subscriptions[0],
					async () => {},
				);
				const heldFailures: unknown[] = [];
				heldConsumer.lifetime.observeReadFailures((cause) =>
					heldFailures.push(cause),
				);
				const settled: Uint8Array[] = [];
				const healthyConsumer = await consume(
					broker,
					healthyDeclaration.subscriptions[0],
					async (msg) => {
						await msg.ack();
						settled.push(msg.body);
					},
				);
				consumers.push(heldConsumer, healthyConsumer);
				await pollUntil(
					"a failed pull of the held subscription is reported",
					() => heldFailures.length > 0,
					20_000,
					systemClock,
				);

				await publishedEach(broker, healthy.topic, [1, 2, 3]);
				await pollUntil(
					"three deliveries settle on the server",
					async () =>
						settled.length === 3 && (await ackPending(healthy.token)) === 0,
					5_000,
					systemClock,
				);

				expect([
					settled,
					healthyConsumer.lifetime.state.status,
					heldConsumer.lifetime.state.status,
				]).toEqual([
					[new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
					"running",
					"running",
				]);
			}, 30_000);
		});

		describe("when the connection fails", () => {
			async function subscribedThrough(proxy: FaultProxy) {
				const { topic } = uniqueTopic();
				const probe = new RecordingBrokerProbe();
				const broker = natsBroker({ servers: [proxy.url], replicas: 1, probe })(
					createFlumeInstance({ clock: new SystemClock(), random }),
				);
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

				const publisher = await connectedBroker();

				return {
					broker,
					consumer,
					disconnected: () => probe.connectionEvents.includes("disconnected"),
					async publishAndReceive() {
						await publisher.publish(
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
				const { consumer, disconnected, publishAndReceive } =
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
					await publishAndReceive(),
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

			it("reports the server's failure to confirm the end of its pull when it stops", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer } = await subscribedThrough(proxy);
				const failures: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => failures.push(cause));
				const confirming = proxy.stallOn("PING");

				const stopping = consumer.stop();
				await confirming;
				proxy.refuseNew();
				proxy.sever();
				await stopping;

				expect(failures).toEqual([expect.any(RequestError)]);
			});

			it("ends a stop still waiting for the end of its pull when the broker closes", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { broker, consumer } = await subscribedThrough(proxy);
				const confirming = proxy.stallOn("PING");
				const stopping = consumer.stop();
				await confirming;

				await broker.close(new AbortController().signal);
				await stopping;

				expect(consumer.lifetime.state.status).toBe("stopped");
			});

			it("delivers again after the connection drops once", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer, disconnected, publishAndReceive } =
					await subscribedThrough(proxy);

				proxy.sever();
				await pollUntil(
					"the broker reports a disconnect",
					disconnected,
					5_000,
					systemClock,
				);

				expect([
					await publishAndReceive(),
					consumer.lifetime.state.status,
				]).toEqual([new Uint8Array([2]), "running"]);
			});

			it("delivers again after the connection stops answering", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { consumer, disconnected, publishAndReceive } =
					await subscribedThrough(proxy);

				proxy.silence();
				await pollUntil(
					"the broker reports a disconnect",
					disconnected,
					40_000,
					systemClock,
				);

				expect([
					await publishAndReceive(),
					consumer.lifetime.state.status,
				]).toEqual([new Uint8Array([2]), "running"]);
			}, 60_000);
		});
	});
});
