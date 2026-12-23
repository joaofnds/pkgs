import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	EventId,
	FlumeInstance,
	SystemClock,
	SystemRandom,
} from "@joaofnds/flume";
import {
	consume,
	createFlumeInstance,
	Declarer,
} from "@joaofnds/flume/testing";
import {
	FaultProxy,
	holdRedisRepliesAfter,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { ClientOfflineError, createClient } from "redis";
import { redisBroker } from "../src/index";
import { READ_SOCKET_TIMEOUT_MS } from "../src/redis-connection";
import { readingConnectionName } from "../src/redis-connection-names";
import { groupName, topicStreamKey } from "../src/redis-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { rejectionOf } from "../src/test-support/rejection-of";
import { brokerUrl } from "./broker-url";
import { connectionIdsNamed } from "./support/connection-ids-named";
import { declaration } from "./support/declaration";
import { publishEach } from "./support/publish-each";
import { uniqueTopic } from "./support/unique-topic";

const unbounded = new AbortController().signal;
const systemClock = new SystemClock();
const random = new SystemRandom();

describe.concurrent("RedisBroker consuming when its connection fails", () => {
	let inspector: ReturnType<typeof createClient>;

	beforeAll(async () => {
		inspector = createClient({ url: brokerUrl() });
		await inspector.connect();
	});

	afterAll(() => inspector.destroy());

	function flumeInstance(): FlumeInstance {
		return createFlumeInstance({ clock: systemClock, random });
	}

	async function subscribedThrough(
		proxy: FaultProxy,
		running: AsyncDisposableStack,
	) {
		const topic = uniqueTopic();
		const probe = new RecordingBrokerProbe();
		const broker = redisBroker({ url: proxy.url, probe })(flumeInstance());

		running.defer(() => broker.close(unbounded));
		await broker.connect(unbounded);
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
			consumer,
			delivered: delivered.promise,
			async untilDisconnected(withinMs: number): Promise<void> {
				await pollUntil(
					"the broker reports a disconnect",
					() => probe.connectionEvents.includes("disconnected"),
					withinMs,
					systemClock,
				);
			},
			async publishOnceConnected(): Promise<Uint8Array> {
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
		await using running = new AsyncDisposableStack();
		const { consumer, untilDisconnected, publishOnceConnected } =
			await subscribedThrough(proxy, running);
		proxy.refuseNew();
		proxy.sever();
		await untilDisconnected(5_000);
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

	it("rejects an acknowledgement at once while its connection dials, so nothing queues", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await using running = new AsyncDisposableStack();
		const { delivered, publishOnceConnected } = await subscribedThrough(
			proxy,
			running,
		);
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
		await using running = new AsyncDisposableStack();
		const { consumer, untilDisconnected, publishOnceConnected } =
			await subscribedThrough(proxy, running);

		proxy.sever();
		await untilDisconnected(5_000);

		expect([
			await publishOnceConnected(),
			consumer.lifetime.state.status,
		]).toEqual([new Uint8Array([2]), "running"]);
	});

	it("delivers again after the connection stops answering", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await using running = new AsyncDisposableStack();
		const { consumer, untilDisconnected, publishOnceConnected } =
			await subscribedThrough(proxy, running);

		proxy.silence();
		await untilDisconnected(20_000);

		expect([
			await publishOnceConnected(),
			consumer.lifetime.state.status,
		]).toEqual([new Uint8Array([2]), "running"]);
	}, 30_000);

	it("keeps delivering and settling a subscription's messages while the server never answers another's reads", async () => {
		using proxy = await FaultProxy.start(brokerUrl());
		await using running = new AsyncDisposableStack();
		const held = declaration(uniqueTopic());
		const healthy = declaration(uniqueTopic());
		const heldKey = topicStreamKey(held.subscriptions[0].topic);
		proxy.filterConnections(() =>
			holdRedisRepliesAfter(
				(args) => args[0] === "XREADGROUP" && args.includes(heldKey),
			),
		);
		const instance = flumeInstance();
		const broker = redisBroker({ url: proxy.url })(instance);
		running.defer(() => broker.close(unbounded));
		await broker.connect(unbounded);
		await new Declarer(broker.topology).declare(held);
		await new Declarer(broker.topology).declare(healthy);
		const heldConsumer = await consume(
			broker,
			held.subscriptions[0],
			async () => {},
		);
		running.defer(() => heldConsumer.stop());
		const settled: Uint8Array[] = [];
		const healthyConsumer = await consume(
			broker,
			healthy.subscriptions[0],
			async (msg) => {
				await msg.ack();
				settled.push(msg.body);
			},
		);
		running.defer(() => healthyConsumer.stop());
		const heldReader = readingConnectionName(instance, held.subscriptions[0]);
		await pollUntil(
			"the held subscription's reader connects",
			async () => (await connectionIdsNamed(inspector, heldReader)).length > 0,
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

		const { pending } = await inspector.xPending(
			topicStreamKey(healthy.subscriptions[0].topic),
			groupName(healthy.subscriptions[0]),
		);

		expect([
			settled,
			pending,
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
