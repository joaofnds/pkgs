import { describe, expect, it } from "bun:test";
import {
	ConsumerBindingError,
	DeliveryMode,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { deadline, usernamePasswordAuthenticator } from "@nats-io/nats-core";
import { NatsStreamsBroker } from "../src/index";
import { subjectFor } from "../src/nats-address";
import { competingAddress, LIVE_STREAM } from "../src/test-support/addresses";
import {
	NatsHarness,
	RECOVERY_IDLE_HEARTBEAT_MS,
} from "./support/nats-harness";
import { ReloadableNats } from "./support/reloadable-nats";

function subscription(topic = uniqueTopic()): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name: "held",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

describe("JetStream lifecycle ownership", () => {
	it("closes a single late socket before both close callers return", async () => {
		await using harness = await NatsHarness.start();
		const proxy = await harness.proxy();
		proxy.stallOn("CONNECT");
		const broker = new NatsStreamsBroker({ nats: { servers: proxy.url } });
		try {
			const first = broker.connect();
			const second = broker.connect();
			await waitFor(() => proxy.isStalled);
			expect(proxy.activeConnections).toBe(1);
			const results = Promise.allSettled([first, second]);
			const closes = [broker.close(), broker.close()];
			expect(closes[0]).toBe(closes[1]);
			const pending = await Promise.race([
				closes[0].then(() => "closed"),
				new Promise<string>((resolve) => setImmediate(resolve, "pending")),
			]);
			expect(pending).toBe("pending");
			proxy.resume();
			await Promise.all(closes);
			expect((await results).map((result) => result.status)).toEqual([
				"rejected",
				"rejected",
			]);
			await waitFor(() => proxy.activeConnections === 0);
			expect((await broker.lifetime.terminal).status).toBe("stopped");
		} finally {
			proxy.resume();
			await broker.close();
		}
	});

	it("holds a prepared durable at its position until activation", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker();
		const sub = subscription();
		const received = Promise.withResolvers<void>();
		const prepared = await broker.prepare(sub, async (m) => {
			await m.ack();
			received.resolve();
		});
		await broker.publish(sub.topic, new Uint8Array([1]));
		const info = await harness.jsm.consumers.info(
			LIVE_STREAM.name,
			competingAddress(sub).durable,
		);
		expect(info.num_pending).toBe(1);
		expect(info.num_ack_pending).toBe(0);
		expect(info.num_waiting).toBe(0);

		await prepared.activate();
		await received.promise;
		await prepared.stop();
		expect(await prepared.lifetime.terminal).toEqual({ status: "stopped" });
	});

	it("isolates a refused pull from a sibling on the same connection", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker({
			user: "restricted",
			pass: "test",
		});
		const denied = await broker.consume(subscription("deny"), async () => {});
		const sibling = subscription();
		const delivered = Promise.withResolvers<void>();
		const healthy = await broker.consume(sibling, async (msg) => {
			await msg.ack();
			delivered.resolve();
		});

		expect(await denied.lifetime.terminal).toMatchObject({
			status: "terminal",
			reason: "refused",
			scope: "subscription",
		});
		await broker.publish(sibling.topic, Uint8Array.of(1));
		await delivered.promise;
		expect(healthy.lifetime.state.status).toBe("running");
	});

	it("reports a refused binding before activating a consumer", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker({
			user: "restricted",
			pass: "test",
		});
		const binding = broker.prepare(subscription("bind-deny"), async () => {});
		await expect(binding).rejects.toBeInstanceOf(ConsumerBindingError);
		await expect(binding).rejects.toMatchObject({ reason: "refused" });
		expect(broker.lifetime.state.status).toBe("running");
	});

	it("isolates a denied native reply inbox on reconnect while its handler is held", async () => {
		await using server = await ReloadableNats.start();
		await using harness = await NatsHarness.start(
			"shared",
			{ idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS },
			server.url,
		);
		const proxy = await harness.proxy();
		const broker = await harness.startBroker(
			{
				servers: proxy.url,
				user: "runtime",
				pass: "test",
				reconnectTimeWait: 100,
			},
			harness.probe,
			{ concurrency: 1 },
		);
		const held = subscription();
		const sibling = subscription();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const received = Promise.withResolvers<void>();
		const pulls = await harness.observePull(competingAddress(held).durable);
		try {
			const blocked = await broker.consume(held, () => {
				entered.resolve();
				return release.promise;
			});
			const healthy = await broker.consume(sibling, async (msg) => {
				await msg.ack();
				received.resolve();
			});
			const pull = await deadline(pulls[Symbol.asyncIterator]().next(), 3000);
			const reply: string | undefined = pull.value?.reply;
			if (!reply) throw new Error("JetStream pull had no reply inbox");
			await broker.publish(held.topic, Uint8Array.of(1));
			await deadline(entered.promise, 3000);

			proxy.refuseNew();
			proxy.sever();
			await waitFor(() => harness.probe.disconnectedCount > 0);
			await server.denySubscription(reply);
			proxy.acceptNew();

			expect(await deadline(blocked.lifetime.terminal, 3000)).toMatchObject({
				status: "terminal",
				scope: "subscription",
				reason: "refused",
			});
			await broker.publish(sibling.topic, Uint8Array.of(2));
			await deadline(received.promise, 3000);
			expect(healthy.lifetime.state.status).toBe("running");
		} finally {
			release.resolve();
			pulls.unsubscribe();
		}
	});

	it("classifies a refused consumer info request after reconnect", async () => {
		await using harness = await NatsHarness.start("shared", {
			idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
		});
		const proxy = await harness.proxy();
		let user = "shared";
		const broker = await harness.startBroker(
			{
				servers: proxy.url,
				user: undefined,
				pass: undefined,
				authenticator: usernamePasswordAuthenticator(() => user, "test"),
				reconnectTimeWait: 100,
			},
			harness.probe,
			{ concurrency: 1 },
		);
		const sub = subscription("bind-deny");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		try {
			const held = await broker.consume(sub, () => {
				entered.resolve();
				return release.promise;
			});
			await broker.publish(sub.topic, Uint8Array.of(1));
			await entered.promise;

			user = "restricted";
			proxy.sever();

			expect(await held.lifetime.terminal).toMatchObject({
				status: "terminal",
				scope: "subscription",
				reason: "refused",
			});
			expect(broker.lifetime.state.status).toBe("running");
		} finally {
			release.resolve();
		}
	});

	it("preserves an unexpected credential provider failure after an established connection", async () => {
		await using harness = await NatsHarness.start();
		const proxy = await harness.proxy();
		const cause = new Error("credential service failed");
		let broken = false;
		const broker = await harness.startBroker({
			servers: proxy.url,
			user: undefined,
			pass: undefined,
			reconnectTimeWait: 100,
			authenticator: () => {
				if (broken) throw cause;
				return { user: "shared", pass: "test" };
			},
		});

		broken = true;
		proxy.sever();

		expect(await broker.lifetime.terminal).toEqual({
			status: "terminal",
			scope: "connection",
			reason: "failed",
			cause,
		});
	});

	it("reports both subscriptions when the shared connection ends with both handlers held", async () => {
		await using harness = await NatsHarness.start();
		const proxy = await harness.proxy();
		const broker = await harness.startBroker(
			{ servers: proxy.url, reconnect: false },
			harness.probe,
			{ concurrency: 1 },
		);
		const flume = new Flume({
			namespace: "held",
			broker,
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		const release = Promise.withResolvers<void>();
		const firstEntered = Promise.withResolvers<void>();
		const secondEntered = Promise.withResolvers<void>();
		const firstTopic = uniqueTopic();
		const secondTopic = uniqueTopic();
		const first = flume.on(firstTopic, "a", {
			handle: () => {
				firstEntered.resolve();
				return release.promise;
			},
		});
		const second = flume.on(secondTopic, "b", {
			handle: () => {
				secondEntered.resolve();
				return release.promise;
			},
		});
		try {
			await flume.start();
			await Promise.all([
				flume.emit(firstTopic, "a"),
				flume.emit(secondTopic, "b"),
			]);
			await Promise.all([firstEntered.promise, secondEntered.promise]);

			proxy.sever();

			const expected = {
				status: "terminal",
				scope: "connection",
				reason: "exhausted",
			};
			expect(await flume.ended).toMatchObject(expected);
			expect(await first.terminal).toMatchObject(expected);
			expect(await second.terminal).toMatchObject(expected);
			expect(
				harness.probe.consumerStoppedCalls.map((stop) => stop.subject).sort(),
			).toEqual(
				[
					subjectFor(new Topic(firstTopic)),
					subjectFor(new Topic(secondTopic)),
				].sort(),
			);
		} finally {
			release.resolve();
			await flume.stop();
		}
	});

	it.each([
		["connection", "exhausted"],
		["subscription", "missing-topology"],
	] as const)(
		"observes %s loss before held handlers return",
		async (scope, reason) => {
			await using harness = await NatsHarness.start("shared", {
				idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
			});
			const proxy = await harness.proxy();
			const broker = await harness.startBroker(
				{ servers: proxy.url, reconnect: false },
				harness.probe,
				{ concurrency: 1 },
			);
			const sub = subscription();
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const handle = await broker.consume(sub, () => {
				entered.resolve();
				return release.promise;
			});
			try {
				await broker.publish(sub.topic, new Uint8Array([1]));
				await entered.promise;
				if (scope === "connection") {
					proxy.refuseNew();
					proxy.sever();
				} else
					await harness.jsm.consumers.delete(
						LIVE_STREAM.name,
						competingAddress(sub).durable,
					);

				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					reason,
					scope,
				});
				await handle.stop();
			} finally {
				release.resolve();
			}
		},
	);
});
