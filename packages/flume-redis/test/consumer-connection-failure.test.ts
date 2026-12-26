import { afterAll, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	FaultProxy,
	holdRedisRepliesAfter,
	pollUntil,
	rejectionOf,
} from "@joaofnds/flume-test-support";
import { createFlumeInstance } from "@joaofnds/flume/adapter/testing";
import { FakeProbe } from "@joaofnds/flume/testing";
import { ClientOfflineError, SocketClosedUnexpectedlyError } from "redis";

import { RedisBroker } from "../src/redis-broker";
import { READ_SOCKET_TIMEOUT_MS } from "../src/redis-connection";
import { readingConnectionName } from "../src/redis-connection-names";
import { topicStreamKey } from "../src/redis-keys";
import { brokerUrl } from "./broker-url";
import { InspectedServer } from "./support/inspected-server";
import { OpenedBrokers } from "./support/opened-brokers";
import { ProxiedSubscription } from "./support/proxied-subscription";
import { refreshingCache } from "./support/refreshing-cache";
import { SubscriptionPair } from "./support/subscription-pair";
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

			const delivery = await subscription.deliveredOnceConnected();
			expect({
				whileUnreachable,
				delivered: delivery.body,
				after: subscription.status,
			}).toEqual({
				whileUnreachable: "running",
				delivered: new Uint8Array([2]),
				after: "running",
			});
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
			await using running = new AsyncDisposableStack();
			const flume = running.adopt(
				refreshingCache({ topic: uniqueTopic(), url: proxy.url }),
				(instance) => instance.stop(),
			);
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

			expect(flume.status().subscriptions).toMatchObject([
				{ state: { status: "stopped" } },
			]);
		});

		it("reports no failed read when it stops a broadcast subscription while the server is unreachable", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using running = new AsyncDisposableStack();
			const probe = new FakeProbe();
			const flume = running.adopt(
				refreshingCache({ topic: uniqueTopic(), url: proxy.url, probe }),
				(instance) => instance.stop(),
			);
			await flume.start();
			proxy.refuseNew();
			proxy.sever();
			await pollUntil(
				"flume reports the read the outage ended",
				() => !flume.status().connected && probe.readFailedCalls.length > 0,
				5_000,
				systemClock,
			);
			probe.reset();

			await flume.stop();

			expect(probe.readFailedCalls).toEqual([]);
		});

		it("delivers again after the connection drops once", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);

			proxy.sever();
			await subscription.untilDisconnected(5_000);

			const delivery = await subscription.deliveredOnceConnected();
			expect([delivery.body, subscription.status]).toEqual([
				new Uint8Array([2]),
				"running",
			]);
		});

		it("delivers again after the connection stops answering", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const subscription = await ProxiedSubscription.start(brokers, proxy.url);

			proxy.silence();
			await subscription.untilDisconnected(20_000);

			const delivery = await subscription.deliveredOnceConnected();
			expect([delivery.body, subscription.status]).toEqual([
				new Uint8Array([2]),
				"running",
			]);
		}, 30_000);

		it("keeps delivering a subscription's messages while the server never answers another's reads", async () => {
			using proxy = await FaultProxy.start(brokerUrl());
			await using brokers = new OpenedBrokers({ clock: systemClock, random });
			const topic = uniqueTopic();
			proxy.filterConnections(() =>
				holdRedisRepliesAfter(
					(args) =>
						args[0] === "XREADGROUP" && args.includes(topicStreamKey(topic)),
				),
			);
			const instance = createFlumeInstance({ clock: systemClock, random });
			const pair = await SubscriptionPair.start(brokers, {
				topic,
				instance,
				url: proxy.url,
			});
			const reader = readingConnectionName(instance, pair.troubledSub);
			await server.connections.untilDialledAgain(reader, {
				before: await server.connections.idsNamed(reader),
				withinMs: READ_SOCKET_TIMEOUT_MS + 5_000,
			});

			const healthy = await pair.healthyReceives();

			expect({ healthy, troubled: pair.troubledStatus }).toEqual({
				healthy: { received: new Uint8Array([2]), status: "running" },
				troubled: "running",
			});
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
				const reader = await server.connections.readingIdOf(instance);

				await server.connections.kill(reader);
				await server.connections.untilReadWaits(instance, [reader]);

				expect(failures).toEqual([new SocketClosedUnexpectedlyError()]);
			});
		});

		describe("while the connection dials", () => {
			it("rejects an acknowledgement at once, so nothing queues", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				await using brokers = new OpenedBrokers({ clock: systemClock, random });
				const subscription = await ProxiedSubscription.start(
					brokers,
					proxy.url,
				);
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
		});
	});
});
