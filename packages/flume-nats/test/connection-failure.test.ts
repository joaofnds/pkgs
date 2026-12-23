import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	Broker,
	DeliveredMessage,
	EventId,
	Flume,
	SystemClock,
	SystemRandom,
	Topic,
} from "@joaofnds/flume";
import {
	consume,
	createFlumeInstance,
	Declarer,
	FakeProbe,
	PUBLISH_WINDOW_MAX_COUNT,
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
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import {
	connect,
	NatsConnection,
	RequestError,
	TimeoutError,
} from "@nats-io/transport-node";
import { natsBroker } from "../src/index";
import { NatsBroker } from "../src/nats-broker";
import {
	consumerName,
	redriveStreamName,
	topicStreamName,
} from "../src/nats-names";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { brokerUrl } from "./broker-url";
import { declaration } from "./support/declaration";
import { outBytesAcrossOutage } from "./support/out-bytes-across-outage";
import { publishedEach } from "./support/published-each";
import { RecordedDials } from "./support/recorded-dials";
import { uniqueTestTopic } from "./support/unique-test-topic";

const OUTAGE_SECONDS = 60;

const unbounded = new AbortController().signal;
const systemClock = new SystemClock();
const random = new SystemRandom();

describe.concurrent("NatsBroker when its connection fails", () => {
	let inspector: NatsConnection;
	let manager: JetStreamManager;

	beforeAll(async () => {
		inspector = await connect({ servers: brokerUrl() });
		manager = await jetstreamManager(inspector);
	});

	afterAll(() => inspector.close());

	async function connectedBroker(
		running: AsyncDisposableStack,
		{
			url = brokerUrl(),
			probe = new RecordingBrokerProbe(),
		}: {
			readonly url?: string;
			readonly probe?: RecordingBrokerProbe;
		} = {},
	): Promise<Broker> {
		const broker = natsBroker({ servers: [url], replicas: 1, probe })(
			createFlumeInstance({ clock: systemClock, random }),
		);
		running.defer(() => broker.close(unbounded));
		await broker.connect(unbounded);
		return broker;
	}

	describe("when the server is unreachable for a minute under publish load", () => {
		/** Emits a full publish window in each second of the outage, and returns the outcome of every emit. */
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
				await elapsed(1_000, systemClock);
			}
			return Promise.all(emits);
		}

		it("refuses every emit as disconnected, stores none and sends at most one extension per held slot", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const { topic } = uniqueTestTopic();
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
			running.defer(() => flume.stop());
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
			const { state } = await manager.streams.info(topicStreamName(topic));
			handler.release();
			await flume.stop();

			expect({
				outcomes: tally(outcomes),
				storedDuringOutage: state.messages - slots,
			}).toEqual({
				outcomes: { disconnected: OUTAGE_SECONDS * PUBLISH_WINDOW_MAX_COUNT },
				storedDuringOutage: 0,
			});
			expect(bytesAtReconnect - bytesAtDisconnect).toBeLessThanOrEqual(
				slots * "+WPI".length,
			);
		}, 120_000);
	});

	describe("when the server never answers one subscription's pulls", () => {
		it.each([
			{ route: "topic", streamName: topicStreamName },
			{ route: "redrive", streamName: redriveStreamName },
		])(
			"reports each failed pull of its $route stream and delivers again once the server answers",
			async ({ streamName }) => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using running = new AsyncDisposableStack();
				const { topic } = uniqueTestTopic();
				const declared = declaration(topic);
				const [subscription] = declared.subscriptions;
				let dropping = true;
				proxy.filterConnections(() =>
					dropNatsPublishes(
						`$JS.API.CONSUMER.MSG.NEXT.${streamName(topic)}.${consumerName(subscription)}`,
						() => dropping,
					),
				);
				const broker = await connectedBroker(running, { url: proxy.url });
				await new Declarer(broker.topology).declare(declared);
				const received: Uint8Array[] = [];
				const consumer = await consume(broker, subscription, async (msg) => {
					received.push(msg.body);
				});
				running.defer(() => consumer.stop());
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
				await publishedEach(broker, topic, [1]);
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
			},
			45_000,
		);

		it("keeps delivering and settling the other subscription's messages", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const held = uniqueTestTopic();
			const healthy = uniqueTestTopic();
			const heldDeclaration = declaration(held.topic);
			const healthyDeclaration = declaration(healthy.topic);
			const [heldSubscription] = heldDeclaration.subscriptions;
			const [healthySubscription] = healthyDeclaration.subscriptions;
			proxy.filterConnections(() =>
				dropNatsPublishes(
					`$JS.API.CONSUMER.MSG.NEXT.${topicStreamName(held.topic)}.${consumerName(heldSubscription)}`,
				),
			);
			const broker = await connectedBroker(running, { url: proxy.url });
			await new Declarer(broker.topology).declare(heldDeclaration);
			await new Declarer(broker.topology).declare(healthyDeclaration);
			const heldConsumer = await consume(
				broker,
				heldSubscription,
				async () => {},
			);
			running.defer(() => heldConsumer.stop());
			const heldFailures: unknown[] = [];
			heldConsumer.lifetime.observeReadFailures((cause) =>
				heldFailures.push(cause),
			);
			const settled: Uint8Array[] = [];
			const healthyConsumer = await consume(
				broker,
				healthySubscription,
				async (msg) => {
					await msg.ack();
					settled.push(msg.body);
				},
			);
			running.defer(() => healthyConsumer.stop());
			await pollUntil(
				"a failed pull of the held subscription is reported",
				() => heldFailures.length > 0,
				20_000,
				systemClock,
			);

			await publishedEach(broker, healthy.topic, [1, 2, 3]);
			await pollUntil(
				"three deliveries settle on the server",
				async () => {
					const consumer = await manager.consumers.info(
						topicStreamName(healthy.topic),
						consumerName(healthySubscription),
					);
					return settled.length === 3 && consumer.num_ack_pending === 0;
				},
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

	describe("when it consumes through the failing connection", () => {
		async function subscribedThrough(
			proxy: FaultProxy,
			running: AsyncDisposableStack,
		) {
			const { topic } = uniqueTestTopic();
			const probe = new RecordingBrokerProbe();
			const publisher = await connectedBroker(running);
			const broker = await connectedBroker(running, { url: proxy.url, probe });
			const declared = declaration(topic);
			await new Declarer(broker.topology).declare(declared);
			const delivered = Promise.withResolvers<DeliveredMessage>();
			const consumer = await consume(
				broker,
				declared.subscriptions[0],
				async (msg) => delivered.resolve(msg),
			);
			running.defer(() => consumer.stop());

			return {
				broker,
				consumer,
				async untilDisconnected(withinMs: number): Promise<void> {
					await pollUntil(
						"the broker reports a disconnect",
						() => probe.connectionEvents.includes("disconnected"),
						withinMs,
						systemClock,
					);
				},
				async publishAndReceive(): Promise<Uint8Array> {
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
			await using running = new AsyncDisposableStack();
			const { consumer, untilDisconnected, publishAndReceive } =
				await subscribedThrough(proxy, running);
			proxy.refuseNew();
			proxy.sever();
			await untilDisconnected(5_000);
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
			await using running = new AsyncDisposableStack();
			const { consumer, untilDisconnected } = await subscribedThrough(
				proxy,
				running,
			);
			proxy.refuseNew();
			proxy.sever();
			await untilDisconnected(5_000);

			await consumer.stop();

			expect(consumer.lifetime.state.status).toBe("stopped");
		});

		it("reports the server's failure to confirm the end of its pull when it stops", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const { consumer } = await subscribedThrough(proxy, running);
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
			await using running = new AsyncDisposableStack();
			const { broker, consumer } = await subscribedThrough(proxy, running);
			const confirming = proxy.stallOn("PING");
			const stopping = consumer.stop();
			await confirming;

			await broker.close(unbounded);
			await stopping;

			expect(consumer.lifetime.state.status).toBe("stopped");
		});

		it("delivers again after the connection drops once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const { consumer, untilDisconnected, publishAndReceive } =
				await subscribedThrough(proxy, running);

			proxy.sever();
			await untilDisconnected(5_000);

			expect([
				await publishAndReceive(),
				consumer.lifetime.state.status,
			]).toEqual([new Uint8Array([2]), "running"]);
		});

		it("delivers again after the connection stops answering", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const { consumer, untilDisconnected, publishAndReceive } =
				await subscribedThrough(proxy, running);

			proxy.silence();
			await untilDisconnected(40_000);

			expect([
				await publishAndReceive(),
				consumer.lifetime.state.status,
			]).toEqual([new Uint8Array([2]), "running"]);
		}, 60_000);
	});
});
