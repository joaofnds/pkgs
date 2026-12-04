import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	Broker,
	Clock,
	createFlumeInstance,
	DeliveredMessage,
	DeliveryMode,
	EventId,
	Retention,
	RetryPolicy,
	Subscription,
	SystemClock,
	SystemRandom,
	Topic,
	TopicDeclaration,
} from "@joaofnds/flume";
import { FakeClock, RecordingHandler } from "@joaofnds/flume/testing";
import {
	AckPolicy,
	DeliverPolicy,
	JetStreamApiCodes,
	JetStreamApiError,
	JetStreamManager,
	jetstreamManager,
	RetentionPolicy,
} from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	nanos,
	usernamePasswordAuthenticator,
} from "@nats-io/transport-node";
import { NatsBrokerAlreadyConnectedError, natsBroker } from "../src/index";
import { brokerUrl } from "./broker-url";

const HOUR_MS = 60 * 60 * 1000;
const random = new SystemRandom();
const brokers: Broker[] = [];
let inspector: NatsConnection;
let manager: JetStreamManager;

beforeAll(async () => {
	inspector = await connect({ servers: brokerUrl() });
	manager = await jetstreamManager(inspector);
});

afterAll(async () => {
	await Promise.all(brokers.map((broker) => broker.close()));
	await inspector.close();
});

function asUser(user: string) {
	return usernamePasswordAuthenticator(user, user);
}

async function connectionsOf(user: string): Promise<number> {
	const system = await connect({
		servers: brokerUrl(),
		authenticator: asUser("sys"),
	});
	try {
		const reply = await system.request(
			"$SYS.REQ.SERVER.PING.CONNZ",
			JSON.stringify({ auth: true, user }),
		);
		return reply.json<{ data: { num_connections: number } }>().data
			.num_connections;
	} finally {
		await system.close();
	}
}

async function connectedBroker(
	clock: Clock = new SystemClock(),
): Promise<Broker> {
	const broker = natsBroker({ servers: [brokerUrl()] })(
		createFlumeInstance({ clock, random }),
	);
	brokers.push(broker);

	await broker.connect();
	return broker;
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
				name: "label.print",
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

function mapped(topic: Topic): string {
	return topic.name.replaceAll(".", "_");
}

async function serverTimeMs(): Promise<number> {
	const { ts } = await manager.streams.info("flume_topology");
	if (ts === undefined) throw new Error("stream info carries no server time");
	return Date.parse(ts);
}

async function ackPending(topic: Topic): Promise<number> {
	const info = await manager.consumers.info(
		`flume__${mapped(topic)}`,
		"shipping__label_print",
	);
	return info.num_ack_pending;
}

async function entry(subject: string) {
	const stored = await manager.streams.getMessage("flume_topology", {
		last_by_subj: subject,
	});
	if (stored === null) throw new Error(`no record entry on ${subject}`);
	return { seq: stored.seq, value: stored.json<unknown>() };
}

describe("NatsBroker", () => {
	describe("connect", () => {
		it("authenticates with the authenticator it is given", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			const before = await connectionsOf("billing");

			await broker.connect();

			expect(await connectionsOf("billing")).toBe(before + 1);
		});

		it("closes its connection when its user may not use JetStream", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				authenticator: asUser("nojs"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));

			const failure = await broker.connect().then(
				() => undefined,
				(error: unknown) => error,
			);

			expect([failure, await connectionsOf("nojs")]).toEqual([
				expect.any(Error),
				0,
			]);
		});

		it("refuses a second connect without dialling again", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			await broker.connect();
			const before = await connectionsOf("billing");

			const failure = await broker.connect().then(
				() => undefined,
				(error: unknown) => error,
			);

			expect([failure, await connectionsOf("billing")]).toEqual([
				expect.any(NatsBrokerAlreadyConnectedError),
				before,
			]);
		});

		it("refuses a connect made while the first is still dialling", async () => {
			const broker = natsBroker({
				servers: [brokerUrl()],
				authenticator: asUser("billing"),
			})(createFlumeInstance({ clock: new SystemClock(), random }));
			brokers.push(broker);
			const before = await connectionsOf("billing");

			const outcomes = await Promise.allSettled([
				broker.connect(),
				broker.connect(),
			]);

			expect([
				outcomes.map(({ status }) => status),
				await connectionsOf("billing"),
			]).toEqual([["fulfilled", "rejected"], before + 1]);
		});

		it("keeps serving on its first connection after refusing a second", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			await broker.connect().catch(() => {});

			await broker.declare(declaration(topic));

			expect(await entry(`flume_topology.topic.${mapped(topic)}`)).toEqual(
				expect.objectContaining({ seq: expect.any(Number) }),
			);
		});
	});

	describe("declare", () => {
		it("creates the record stream holding one entry per subject", async () => {
			await manager.streams.delete("flume_topology").catch((error: unknown) => {
				if (
					!(error instanceof JetStreamApiError) ||
					error.code !== JetStreamApiCodes.StreamNotFound
				)
					throw error;
			});
			const broker = await connectedBroker();

			await broker.declare({ topics: [], subscriptions: [] });

			expect((await manager.streams.info("flume_topology")).config).toEqual(
				expect.objectContaining({
					subjects: ["flume_topology.>"],
					max_msgs_per_subject: 1,
				}),
			);
		});

		it("creates the topic stream with interest retention on its subject", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await broker.declare(declaration(topic));

			expect(
				(await manager.streams.info(`flume__${mapped(topic)}`)).config,
			).toEqual(
				expect.objectContaining({
					subjects: [`flume.t.${mapped(topic)}`],
					retention: RetentionPolicy.Interest,
				}),
			);
		});

		it("creates the competing consumer at new messages with the lease as its ack wait", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();

			await broker.declare(declaration(topic));

			expect(
				(
					await manager.consumers.info(
						`flume__${mapped(topic)}`,
						"shipping__label_print",
					)
				).config,
			).toEqual(
				expect.objectContaining({
					ack_policy: AckPolicy.Explicit,
					ack_wait: nanos(30_000),
					deliver_policy: DeliverPolicy.New,
					max_deliver: -1,
				}),
			);
		});

		it("writes each record entry at the server time of the first declaration", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker(new FakeClock());
			await broker.declare({ topics: [], subscriptions: [] });
			const before = await serverTimeMs();

			await broker.declare(declaration(topic));

			const after = await serverTimeMs();
			const topicEntry = await entry(`flume_topology.topic.${mapped(topic)}`);
			const subscriptionEntry = await entry(
				`flume_topology.sub.${mapped(topic)}.shipping.label_print`,
			);
			expect(topicEntry.value).toEqual({
				version: 1,
				owner: "billing",
				declaredAt: expect.any(Number),
				state: "active",
				settings: { strategy: "untilAcknowledged", maxAgeMs: HOUR_MS },
			});
			expect(subscriptionEntry.value).toEqual({
				version: 1,
				owner: "shipping",
				declaredAt: expect.any(Number),
				state: "active",
				settings: { delivery: "competing", leaseMs: 30_000, maxAttempts: 3 },
			});
			for (const { declaredAt } of [
				topicEntry.value,
				subscriptionEntry.value,
			] as {
				declaredAt: number;
			}[]) {
				expect(declaredAt).toBeGreaterThanOrEqual(before);
				expect(declaredAt).toBeLessThanOrEqual(after);
			}
		});

		it("keeps the entries a later declaration finds", async () => {
			const topic = uniqueTopic();
			const first = await connectedBroker();
			await first.declare(declaration(topic));
			const firstEntry = await entry(`flume_topology.topic.${mapped(topic)}`);
			const second = await connectedBroker();

			await second.declare(declaration(topic));

			expect(await entry(`flume_topology.topic.${mapped(topic)}`)).toEqual(
				firstEntry,
			);
		});
	});

	describe("consume", () => {
		it("acknowledges a delivery on the server when it is acked", async () => {
			const topic = uniqueTopic();
			const broker = await connectedBroker();
			const declared = declaration(topic);
			await broker.declare(declared);
			const delivered = Promise.withResolvers<DeliveredMessage>();
			const running = await broker.consume(
				declared.subscriptions[0],
				async (msg) => delivered.resolve(msg),
			);
			await broker.publish(
				topic,
				new Uint8Array([1]),
				new EventId({ producer: "billing", value: "e-1" }),
			);
			const msg = await delivered.promise;
			const pendingBefore = await ackPending(topic);

			await msg.ack();

			await running.stop();
			expect([pendingBefore, await ackPending(topic)]).toEqual([1, 0]);
		});
	});
});
