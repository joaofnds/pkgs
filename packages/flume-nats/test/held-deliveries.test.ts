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
	DeliveredMessage,
	DeliveryMode,
	EventId,
	Retention,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
} from "@joaofnds/flume";
import {
	consume,
	createFlumeInstance,
	Declarer,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { FaultProxy, pollUntil } from "@joaofnds/flume-test-support";
import {
	ConsumerInfo,
	JetStreamManager,
	jetstreamManager,
} from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	PermissionViolationError,
	RequestError,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { consumerName, topicStreamName } from "../src/nats-names";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { brokerUrl } from "./broker-url";
import { rejectionOf } from "./rejection-of";
import { HeldDeliveries } from "./support/held-deliveries";

const HOUR_MS = 60 * 60 * 1000;
const SLOTS = 4;
const systemClock = new SystemClock();
const random = new SystemRandom();

describe("NatsBroker holding deliveries", () => {
	let inspector: NatsConnection;
	let manager: JetStreamManager;
	let publisher: Broker;
	let sub: Subscription;
	let deliveries: HeldDeliveries;
	let consumer: RunningConsumer;
	let consuming: Broker;
	let probe: RecordingBrokerProbe;

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterAll(() => inspector.close());

	beforeEach(async () => {
		probe = new RecordingBrokerProbe();
		deliveries = new HeldDeliveries();
		publisher = brokerThrough(brokerUrl());
		await publisher.connect(new AbortController().signal);
		const topic = new Topic(`orders.${random.id()}`);
		sub = new Subscription({
			topic,
			namespace: "shipping",
			name: "label.print",
			handler: new RecordingHandler(),
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
			slots: SLOTS,
		});
		await new Declarer(publisher.topology).declare(declaration());
	});

	afterEach(async () => {
		deliveries.release();
		await consumer.stop();
		await consuming.close(new AbortController().signal);
		await publisher.close(new AbortController().signal);
	});

	function declaration() {
		return {
			topics: [
				new TopicDeclaration({
					topic: sub.topic,
					owner: "billing",
					retention: Retention.window({ maxAgeMs: HOUR_MS }),
				}),
			],
			subscriptions: [sub],
		};
	}

	function brokerThrough(server: string, user?: string): Broker {
		return natsBroker({
			servers: [server],
			replicas: 1,
			probe,
			authenticator: user
				? usernamePasswordAuthenticator(user, user)
				: undefined,
		})(createFlumeInstance({ clock: systemClock, random }));
	}

	async function published(values: readonly number[]): Promise<void> {
		for (const value of values)
			await publisher.publish(
				sub.topic,
				new Uint8Array([value]),
				new EventId({ producer: "billing", value: `e-${value}` }),
			);
	}

	async function consumeThrough(broker: Broker): Promise<void> {
		consuming = broker;
		await consuming.connect(new AbortController().signal);
		consumer = await consume(consuming, sub, deliveries.hold);
	}

	function position(): Promise<ConsumerInfo> {
		return manager.consumers.info(
			topicStreamName(sub.topic),
			consumerName(sub),
		);
	}

	async function held(count: number): Promise<void> {
		await pollUntil(
			`${count} deliveries are held`,
			() => deliveries.messages.length >= count,
			10_000,
			systemClock,
		);
	}

	/** Cuts the consuming broker's connection while a pull waits for more, and returns once it is back. */
	async function cut(proxy: FaultProxy): Promise<void> {
		await pollUntil(
			"a pull waits on the server",
			async () => (await position()).num_waiting === 1,
			5_000,
			systemClock,
		);
		proxy.sever();
		await pollUntil(
			"the broker reconnects",
			() => probe.connectionEvents.includes("reconnected"),
			10_000,
			systemClock,
		);
	}

	it("takes no delivery past its slots when the connection comes back with some of them taken", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await consumeThrough(brokerThrough(proxy.url));
		await published([1, 2]);
		await held(2);

		await cut(proxy);
		await published([3, 4, 5, 6, 7, 8]);
		await held(SLOTS);

		const { num_ack_pending, num_pending } = await position();
		expect({
			held: deliveries.messages.length,
			num_ack_pending,
			num_pending,
		}).toEqual({ held: SLOTS, num_ack_pending: SLOTS, num_pending: 4 });
	});

	it("still extends a delivery it held as its connection dropped once it is back", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await consumeThrough(brokerThrough(proxy.url));
		await published([1]);
		await held(1);

		await cut(proxy);

		expect(await deliveries.messages[0].extend()).toBe("held");
	});

	it("extends a delivery that reached it after its connection came back", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await consumeThrough(brokerThrough(proxy.url));

		await cut(proxy);
		await published([1]);
		await held(1);

		expect(await deliveries.messages[0].extend()).toBe("held");
	});

	it("parks a message of a topic stream created again while every slot was busy, beside the one parked from its sequence before", async () => {
		const frame = (value: number) => new Uint8Array([value]);
		await consumeThrough(brokerThrough(brokerUrl()));
		await published([1, 2, 3, 4]);
		await held(SLOTS);
		await deliveries.messages[0].park(
			sub.parkingAddress(),
			frame(1),
			new AbortController().signal,
		);
		await manager.streams.delete(topicStreamName(sub.topic));
		const again = declaration();
		await new Declarer(publisher.topology).declare(again, { recreate: again });
		await published([5]);
		deliveries.release();
		await held(SLOTS + 1);
		const created = deliveries.messages[SLOTS];

		await created.park(
			sub.parkingAddress(),
			frame(5),
			new AbortController().signal,
		);

		const parked = await publisher.parking.list(
			sub,
			{ limit: 10 },
			new AbortController().signal,
		);
		expect({
			sequences: [deliveries.messages[0].id, created.id],
			parked: parked.map((entry) => entry.kind === "frame" && entry.frame),
		}).toEqual({ sequences: ["1", "1"], parked: [frame(1), frame(5)] });
	});

	it.each([
		{
			action: "an acknowledgement",
			settle: (msg: DeliveredMessage) => msg.ack(),
		},
		{
			action: "an extension",
			settle: async (msg: DeliveredMessage) => {
				await msg.extend();
			},
		},
		{
			action: "a hand-back",
			settle: async (msg: DeliveredMessage) => {
				await msg.nack();
			},
		},
	])(
		"ends the subscription as failed, with the denial, once the server denies $action",
		async ({ settle }) => {
			await consumeThrough(brokerThrough(brokerUrl(), "noack"));
			await published([1]);
			await held(1);

			const failure = await rejectionOf(settle(deliveries.messages[0]));

			expect({ failure, ending: consumer.lifetime.state }).toEqual({
				failure: expect.any(RequestError),
				ending: {
					status: "terminal",
					reason: "failed",
					cause: expect.any(PermissionViolationError),
				},
			});
		},
	);
});
