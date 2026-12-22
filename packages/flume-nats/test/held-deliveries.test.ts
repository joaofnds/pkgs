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
	createFlumeInstance,
	Declarer,
	RecordingHandler,
} from "@joaofnds/flume/testing";
import { pollUntil } from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { connect, NatsConnection } from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { topicStreamName } from "../src/nats-names";
import { brokerUrl } from "./broker-url";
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

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterAll(() => inspector.close());

	beforeEach(async () => {
		deliveries = new HeldDeliveries();
		publisher = connectingBroker();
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

	function connectingBroker(): Broker {
		return natsBroker({ servers: [brokerUrl()], replicas: 1 })(
			createFlumeInstance({ clock: systemClock, random }),
		);
	}

	async function published(values: readonly number[]): Promise<void> {
		for (const value of values)
			await publisher.publish(
				sub.topic,
				new Uint8Array([value]),
				new EventId({ producer: "billing", value: `e-${value}` }),
			);
	}

	async function consume(): Promise<void> {
		consuming = connectingBroker();
		await consuming.connect(new AbortController().signal);
		consumer = await consuming.consume(sub, deliveries.hold);
	}

	async function held(count: number): Promise<void> {
		await pollUntil(
			`${count} deliveries are held`,
			() => deliveries.messages.length >= count,
			10_000,
			systemClock,
		);
	}

	it("parks a message of a topic stream created again while every slot was busy, beside the one parked from its sequence before", async () => {
		const frame = (value: number) => new Uint8Array([value]);
		await consume();
		await published([1, 2, 3, 4]);
		await held(SLOTS);
		await deliveries.messages[0].park(sub.parkingAddress(), frame(1));
		await manager.streams.delete(topicStreamName(sub.topic));
		const again = declaration();
		await new Declarer(publisher.topology).declare(again, { recreate: again });
		await published([5]);
		deliveries.release();
		await held(SLOTS + 1);
		const created = deliveries.messages[SLOTS];

		await created.park(sub.parkingAddress(), frame(5));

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
});
