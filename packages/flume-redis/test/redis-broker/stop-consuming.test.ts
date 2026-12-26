import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";

import { SystemClock, SystemRandom } from "@joaofnds/flume";
import {
	FaultProxy,
	HeldHandler,
	pollUntil,
} from "@joaofnds/flume-test-support";
import { FakeProbe } from "@joaofnds/flume/testing";

import { RedisBroker } from "../../src/redis-broker";
import { topicStreamKey } from "../../src/redis-keys";
import { brokerUrl } from "../broker-url";
import { monitored } from "../monitored-commands";
import { answeredPings } from "../support/answered-pings";
import { asUser } from "../support/as-user";
import { CacheGroups } from "../support/cache-groups";
import { dropRedialRepliesAfter } from "../support/drop-redial-replies";
import { InspectedServer } from "../support/inspected-server";
import { isRead } from "../support/is-read";
import { OpenedBrokers } from "../support/opened-brokers";
import { publishEach } from "../support/publish-each";
import { RecordingDeliveries } from "../support/recording-deliveries";
import { refreshingCache } from "../support/refreshing-cache";
import { stopAndListWaitingReads } from "../support/stop-and-list-waiting-reads";
import { uniqueTopic } from "../support/unique-topic";
import { waitingRead } from "../support/waiting-read";

const BROKER_CONNECTIONS = 3;

const systemClock = new SystemClock();
const random = new SystemRandom();

describe(RedisBroker, () => {
	let server: InspectedServer;
	const brokers = new OpenedBrokers({ clock: systemClock, random });

	beforeAll(async () => {
		server = await InspectedServer.connect();
	});

	afterEach(() => brokers.close());

	afterAll(() => server.disconnect());

	describe("consume", () => {
		describe("when it stops while a delivery is on its way from the server", () => {
			it("runs the delivery", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { topic, broker, sub } = await brokers.declare({
					url: proxy.url,
				});
				const deliveries = new RecordingDeliveries();
				await publishEach(broker, topic, ["e-1"]);
				const underWay = proxy.holdRepliesAfter("BLOCK");
				const consumer = await brokers.consume(broker, sub, deliveries.deliver);
				await underWay;

				const stopped = consumer.stop();
				const serverHasTheStop = broker.topology.serverTime();
				await serverHasTheStop;
				proxy.resume();
				await stopped;

				expect(deliveries.messages.map(({ body }) => body)).toEqual([
					new Uint8Array([1]),
				]);
			});
		});

		describe("when it stops while it looks for redeliveries", () => {
			it("begins no wait for a new entry", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { broker, sub } = await brokers.declare({ url: proxy.url });
				const looking = proxy.holdRepliesAfter("XREADGROUP");
				const consumer = await brokers.consume(broker, sub, async () => {});
				await looking;

				const commands = await monitored(server.client, async () => {
					const stopped = consumer.stop();
					proxy.resume();
					await stopped;
				});

				expect(commands.filter(({ args }) => args.includes("BLOCK"))).toEqual(
					[],
				);
			});

			it("spends no attempt of an idle delivery it found", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { broker, sub } = await brokers.declare({ url: proxy.url });
				await server.parking.putOnRedrive(sub, new Uint8Array([9]));
				const redriven = server.redriveGroupOf(sub);
				const id = await redriven.readAndLeaveIdle();
				const looking = proxy.holdRepliesAfter("XPENDING");
				const consumer = await brokers.consume(broker, sub, async () => {});
				await looking;

				const stopped = consumer.stop();
				proxy.resume();
				await stopped;

				expect(await redriven.deliveryCounts(id)).toEqual([1]);
			});

			it("reports no read failure for the look it gave up", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { broker, sub } = await brokers.declare({ url: proxy.url });
				const looking = proxy.holdRepliesAfter("XPENDING");
				const consumer = await brokers.consume(broker, sub, async () => {});
				const failures: unknown[] = [];
				consumer.lifetime.observeReadFailures((cause) => failures.push(cause));
				await looking;

				const stopped = consumer.stop();
				proxy.resume();
				await stopped;

				expect(failures).toEqual([]);
			});
		});

		describe("when it stops while its read waits on the server", () => {
			it("leaves no entry added afterwards pending on the stopped read", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { sub, consumer } = await waitingRead(server, brokers, proxy.url);
				proxy.lingerUpstreams();

				await consumer.stop();
				await server.client.xAdd(topicStreamKey(sub.topic), "*", { late: "1" });

				expect(await server.groupOf(sub).pendingCount()).toBe(0);
			});

			it("closes its reading connection", async () => {
				const { instance, consumer } = await waitingRead(
					server,
					brokers,
					brokerUrl(),
				);

				await consumer.stop();

				expect(
					await server.connections.untilOpen(instance.id, BROKER_CONNECTIONS),
				).toHaveLength(BROKER_CONNECTIONS);
			});

			it("reports no failed read when the server refuses to end it, since it ends by itself", async () => {
				await using user = await server.userWithout("client|unblock");
				const waiting = await waitingRead(server, brokers, user.url);
				const failures: unknown[] = [];
				waiting.consumer.lifetime.observeReadFailures((cause) =>
					failures.push(cause),
				);

				await waiting.consumer.stop();

				expect(failures).toEqual([]);
			});

			it("asks the server to end no read once its reading connection is lost", async () => {
				await using user = await server.userWithout("client|unblock");
				using proxy = await FaultProxy.start(brokerUrl());
				const { instance, consumer } = await waitingRead(
					server,
					brokers,
					asUser({ name: user.name, server: proxy.url }),
				);
				const refusals: unknown[] = [];
				const reader = await server.connections.readingIdOf(instance);
				proxy.holdNew();
				await server.connections.kill(reader);
				await pollUntil(
					"the reading connection is dialled again",
					() => proxy.connectionsHeld > 0,
					5_000,
					systemClock,
				);
				consumer.lifetime.observeReadFailures((cause) => refusals.push(cause));

				await consumer.stop();

				expect(refusals).toEqual([]);
			});

			it("ends the read of a connection it reopened", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { instance, consumer } = await waitingRead(
					server,
					brokers,
					proxy.url,
				);
				const first = await server.connections.readingIdOf(instance);
				proxy.sever();
				await server.connections.untilReadWaits(instance, [first]);

				const waiting = await stopAndListWaitingReads({
					server,
					proxy,
					instance,
					consumer,
				});

				expect(waiting).toEqual([]);
			});

			it("reads nothing on a connection it reopened until the server has said it takes writes", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const waiting = await waitingRead(server, brokers, proxy.url);
				const first = await server.connections.readingIdOf(waiting.instance);

				const commands = await monitored(server.client, async () => {
					const unanswered = dropRedialRepliesAfter(proxy, "\r\nINFO\r\n");

					await server.connections.kill(first);
					await unanswered;
				});

				expect(commands.filter(isRead)).toEqual([]);
			});

			it("ends the read of a connection it reopened after a dial found a read-only replica", async () => {
				using proxy = await FaultProxy.start(brokerUrl());
				const { instance, probe, consumer } = await waitingRead(
					server,
					brokers,
					proxy.url,
				);
				const first = await server.connections.readingIdOf(instance);
				await using fault = await server.faults.replicaOfMissingPrimary();
				await server.connections.kill(first);
				await pollUntil(
					"a dial fails",
					() => probe.dialFailedCauses.length > 0,
					5_000,
					systemClock,
				);
				await fault.end();
				await server.connections.untilReadWaits(instance, [first]);

				const waiting = await stopAndListWaitingReads({
					server,
					proxy,
					instance,
					consumer,
				});

				expect(waiting).toEqual([]);
			});
		});

		describe("when a broadcast subscription stops while its handler runs", () => {
			it("deletes its position once the handler has finished", async () => {
				await using running = new AsyncDisposableStack();
				const topic = uniqueTopic();
				using handler = new HeldHandler();
				const flume = running.adopt(
					refreshingCache({ topic, handler }),
					(instance) => instance.stop(),
				);
				await flume.start();
				await flume.emit(topic.name, "refresh");
				await pollUntil(
					"the handler runs",
					() => handler.running === 1,
					5_000,
					systemClock,
				);
				const groups = new CacheGroups(server.client);

				const stopping = flume.stop();
				await server.connections.untilNoReadWaits(flume.instanceId);
				await answeredPings(server.client, 10);
				const whileRunning = await groups.names(topic);
				handler.release();
				await stopping;

				expect([whileRunning, await groups.names(topic)]).toEqual([
					[groups.nameOf(flume.instanceId)],
					[],
				]);
			});
		});

		describe("when the server refuses a stopping broadcast subscription the deletion of its position", () => {
			it("reports it as a failed sweep, since the sweeps delete what it left", async () => {
				await using user = await server.userWithout("xgroup|destroy");
				await using running = new AsyncDisposableStack();
				const topic = uniqueTopic();
				const probe = new FakeProbe();
				const flume = running.adopt(
					refreshingCache({ topic, url: user.url, probe }),
					(instance) => instance.stop(),
				);
				await flume.start();

				await flume.stop();

				expect({
					failedSweeps: probe.sweepFailedCalls,
					failedReads: probe.readFailedCalls,
				}).toEqual({
					failedSweeps: [
						{
							topic: { name: topic.name },
							error: expect.objectContaining({
								reason: "permission",
								message: expect.stringContaining("NOPERM"),
							}),
						},
					],
					failedReads: [],
				});
			});
		});
	});
});
