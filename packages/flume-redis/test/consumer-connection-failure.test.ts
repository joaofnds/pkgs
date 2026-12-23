import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SystemClock, SystemRandom } from "@joaofnds/flume";
import { createFlumeInstance, Declarer } from "@joaofnds/flume/testing";
import {
	FaultProxy,
	holdRedisRepliesAfter,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { ClientOfflineError, SocketClosedUnexpectedlyError } from "redis";
import { RedisBroker } from "../src/redis-broker";
import { READ_SOCKET_TIMEOUT_MS } from "../src/redis-connection";
import { readingConnectionName } from "../src/redis-connection-names";
import { topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";
import { declaration } from "./support/declaration";
import { InspectedServer } from "./support/inspected-server";
import { OpenedBrokers } from "./support/opened-brokers";
import { ProxiedSubscription } from "./support/proxied-subscription";
import { publishEach } from "./support/publish-each";
import { refreshingCache } from "./support/refreshing-cache";
import { uniqueTopic } from "./support/unique-topic";
import { waitingRead } from "./support/waiting-read";

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	describe.concurrent("consuming when its connection fails", () => {
		let server: InspectedServer;

		beforeAll(async () => {
			server = await InspectedServer.connect();
		});

		afterAll(() => server.disconnect());

		it("keeps the subscription running while the server is unreachable and delivers again once it returns", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await subscription.untilDisconnected(5_000);
			const whileUnreachable = subscription.status;

			proxy.acceptNew();

			expect([
				whileUnreachable,
				(await subscription.deliveredOnceConnected()).body,
				subscription.status,
			]).toEqual(["running", new Uint8Array([2]), "running"]);
		});

		it("stops a subscription while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);
			proxy.refuseNew();
			proxy.sever();
			await subscription.untilDisconnected(5_000);

			await subscription.consumer.stop();

			expect(subscription.status).toBe("stopped");
		});

		it("stops a broadcast subscription while the server is unreachable, leaving its position to the sweeps", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			const flume = refreshingCache({ topic: uniqueTopic(), url: proxy.url });
			await flume.start();
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"flume sees the outage",
				() => !flume.status().connected,
				5_000,
				systemClock,
			);

			await flume.stop();

			expect(await flume.ended).toEqual({
				status: "stopped",
				cleanupErrors: [],
			});
		});

		it("rejects an acknowledgement at once while its connection dials, so nothing queues", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);
			const msg = await subscription.deliveredOnceConnected();
			const connections = proxy.activeConnections;
			proxy.holdNew();
			proxy.sever();
			await pollUntil(
				"every connection dials",
				() => proxy.connectionsHeld === connections,
				5_000,
				systemClock,
			);

			const rejection = await rejectionOf(msg.ack());

			expect(rejection).toEqual(new ClientOfflineError());
		});

		it("delivers again after the connection drops once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);

			proxy.sever();
			await subscription.untilDisconnected(5_000);

			expect([
				(await subscription.deliveredOnceConnected()).body,
				subscription.status,
			]).toEqual([new Uint8Array([2]), "running"]);
		});

		it("delivers again after the connection stops answering", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);

			proxy.silence();
			await subscription.untilDisconnected(20_000);

			expect([
				(await subscription.deliveredOnceConnected()).body,
				subscription.status,
			]).toEqual([new Uint8Array([2]), "running"]);
		}, 30_000);

		it("keeps delivering and settling a subscription's messages while the server never answers another's reads", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const held = declaration(uniqueTopic());
			const healthy = declaration(uniqueTopic());
			const [heldSub] = held.subscriptions;
			const [healthySub] = healthy.subscriptions;
			const heldKey = topicStreamKey(heldSub.topic);
			proxy.filterConnections(() =>
				holdRedisRepliesAfter(
					(args) => args[0] === "XREADGROUP" && args.includes(heldKey),
				),
			);
			const instance = createFlumeInstance({ clock: systemClock, random });
			const broker = await brokers.connect({ instance, url: proxy.url });
			await new Declarer(broker.topology).declare(held);
			await new Declarer(broker.topology).declare(healthy);
			const heldConsumer = await brokers.consume(
				broker,
				heldSub,
				async () => {},
			);
			const settled: Uint8Array[] = [];
			const healthyConsumer = await brokers.consume(
				broker,
				healthySub,
				async (msg) => {
					await msg.ack();
					settled.push(msg.body);
				},
			);
			const heldReader = readingConnectionName(instance, heldSub);
			await pollUntil(
				"the held subscription's reader connects",
				async () => (await server.connections.idsNamed(heldReader)).length > 0,
				5_000,
				systemClock,
			);
			const [firstReader] = await server.connections.idsNamed(heldReader);
			await pollUntil(
				"the held subscription's reader times out and connects again",
				async () =>
					(await server.connections.idsNamed(heldReader)).some(
						(id) => id !== firstReader,
					),
				READ_SOCKET_TIMEOUT_MS + 5_000,
				systemClock,
			);

			await publishEach(
				broker,
				healthySub.topic,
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
				await server.groupOf(healthySub).pendingCount(),
				healthyConsumer.lifetime.state.status,
				heldConsumer.lifetime.state.status,
			]).toEqual([
				[new Uint8Array([1]), new Uint8Array([2]), new Uint8Array([3])],
				0,
				"running",
				"running",
			]);
		}, 30_000);

		describe("when only the subscription's own connection drops", () => {
			it("reports a read failure", async () => {
				await using brokers = new OpenedBrokers({ clock: systemClock, random });
				const { instance, consumer } = await waitingRead(
					server,
					brokers,
					brokerUrl(),
				);
				const failures: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => failures.push(cause));
				const [reader = 0] =
					await server.connections.waitingReaderIdsOf(instance);

				await server.connections.kill(reader);
				await server.connections.untilReadWaits(instance, [reader]);

				expect(failures).toEqual([new SocketClosedUnexpectedlyError()]);
			});
		});
	});
});
