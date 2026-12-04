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
	Clock,
	createFlumeInstance,
	DeliveredMessage,
	DeliveryMode,
	EventId,
	PublishRejectedError,
	Retention,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
} from "@joaofnds/flume";
import { FakeClock, RecordingHandler } from "@joaofnds/flume/testing";
import { createClient } from "redis";
import { redisBroker } from "../src/index";
import { brokerUrl } from "./broker-url";

const HOUR_MS = 60 * 60 * 1000;
const random = new SystemRandom();

interface StoredEntry {
	readonly declaredAt: number;
	readonly [field: string]: unknown;
}

function declaration(topic: Topic) {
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
			}),
		],
	};
}

function uniqueTopic(): Topic {
	return new Topic(`orders.${random.id()}`);
}

describe("RedisBroker", () => {
	let inspector: ReturnType<typeof createClient>;
	let brokers: Broker[];
	let consumers: RunningConsumer[];

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	beforeEach(() => {
		brokers = [];
		consumers = [];
	});

	afterEach(async () => {
		await Promise.all(consumers.map((consumer) => consumer.stop()));
		await Promise.all(brokers.map((broker) => broker.close()));
	});

	async function connectedBroker(
		clock: Clock = new SystemClock(),
	): Promise<Broker> {
		const broker = redisBroker({ url: brokerUrl() })(
			createFlumeInstance({ clock, random }),
		);
		brokers.push(broker);

		await broker.connect();
		return broker;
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

	async function entry(key: string): Promise<StoredEntry> {
		const stored = await inspector.get(key);
		if (stored === null) throw new Error(`no record entry at ${key}`);
		return JSON.parse(stored);
	}

	describe("declare", () => {
		it("creates the topic stream with no entries and a last id of 0-1", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await broker.declare(declaration(topic));

			expect(
				await inspector.xInfoStream(`flume:{${topic.name}}:stream`),
			).toEqual(
				expect.objectContaining({ length: 0, "last-generated-id": "0-1" }),
			);
		});

		it("creates the competing group at the stream's end", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await broker.declare(declaration(topic));

			expect(
				await inspector.xInfoGroups(`flume:{${topic.name}}:stream`),
			).toEqual([
				expect.objectContaining({
					name: "shipping:label",
					"last-delivered-id": "0-1",
				}),
			]);
		});

		it("indexes the subscription under its topic", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await broker.declare(declaration(topic));

			expect(await inspector.sMembers(`flume:{${topic.name}}:subs`)).toEqual([
				"shipping:label",
			]);
		});

		it("refuses a stream key of another type without overwriting it", async () => {
			const topic = uniqueTopic();
			const key = `flume:{${topic.name}}:stream`;
			const broker = await connectedBroker();
			await inspector.set(key, "kept");

			const failure = await broker.declare(declaration(topic)).then(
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
			const broker = await connectedBroker(new FakeClock());
			const before = await serverTimeMs();

			await broker.declare(declaration(topic));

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
				settings: { strategy: "untilAcknowledged", maxAgeMs: HOUR_MS },
			});
			expect(subscriptionEntry).toEqual({
				version: 1,
				owner: "shipping",
				declaredAt: expect.any(Number),
				state: "active",
				settings: { delivery: "competing", leaseMs: 30_000, maxAttempts: 3 },
			});
			expect(topicEntry.declaredAt).toBeWithin(before, after + 1);
			expect(subscriptionEntry.declaredAt).toBeWithin(before, after + 1);
		});

		it("changes nothing a first declaration made when declared again", async () => {
			const topic = uniqueTopic();
			const first = await connectedBroker();
			await first.declare(declaration(topic));
			await first.publish(
				topic,
				new Uint8Array([1]),
				new EventId({ producer: "billing", value: "e-1" }),
			);
			const firstEntry = await entry(`flume:{${topic.name}}:topic`);
			const second = await connectedBroker();

			await second.declare(declaration(topic));

			expect(await entry(`flume:{${topic.name}}:topic`)).toEqual(firstEntry);
			expect(await inspector.xLen(`flume:{${topic.name}}:stream`)).toBe(1);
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
			expect(rejection).toHaveProperty("cause", "lost");
			expect(await inspector.exists(`flume:{${topic.name}}:stream`)).toBe(0);
		});
	});

	describe("consume", () => {
		it("acknowledges a delivery on the server when it is acked", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await broker.declare(declared);
			const delivered = Promise.withResolvers<DeliveredMessage>();
			consumers.push(
				await broker.consume(declared.subscriptions[0], async (msg) =>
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
	});
});
