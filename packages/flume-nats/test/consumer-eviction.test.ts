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
import { addressFor, subjectFor } from "../src/nats-address";
import { competingAddress } from "../src/test-support/addresses";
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
	it("aborts the single held handshake for both close callers", async () => {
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

	it.each([
		[
			"in sequence",
			async (broker: NatsStreamsBroker) => {
				await broker.connect();
				await broker.connect();
			},
		],
		[
			"at once",
			(broker: NatsStreamsBroker) =>
				Promise.all([broker.connect(), broker.connect()]),
		],
	] as const)(
		"keeps one usable connection when connect is called twice %s",
		async (_order, connectTwice) => {
			await using harness = await NatsHarness.start();
			const topic = new Topic(uniqueTopic());
			const topology = await harness.provision({ topics: [topic] });
			let dials = 0;
			const proxy = await harness.proxy(() => dials++);
			const broker = new NatsStreamsBroker({
				topology,
				ackWait: topology.profile.ackWaitMs,
				nats: { servers: proxy.url, user: "shared", pass: "test" },
			});
			try {
				await connectTwice(broker);
				await broker.publish(topic, Uint8Array.of(1));

				expect([dials, proxy.activeConnections]).toEqual([1, 1]);
				expect(
					(await harness.jsm.streams.info(addressFor(topic).stream.name)).state
						.messages,
				).toBe(1);
			} finally {
				await broker.close();
			}
		},
	);

	it("holds a prepared durable at its position until activation", async () => {
		await using harness = await NatsHarness.start();
		const sub = subscription();
		await harness.provision({ subscriptions: [sub] });
		const broker = await harness.startBroker();

		const received = Promise.withResolvers<void>();
		const prepared = await broker.prepare(sub, async (m) => {
			await m.ack();
			received.resolve();
		});
		await broker.publish(sub.topic, new Uint8Array([1]));
		const info = await harness.jsm.consumers.info(
			competingAddress(sub).stream.name,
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

	it.each([
		[
			"before the broker closes",
			async (
				release: () => void,
				settled: () => Promise<void>,
				close: () => Promise<void>,
			) => {
				release();
				await settled();
				await close();
			},
		],
		[
			"after the broker closes",
			async (
				release: () => void,
				settled: () => Promise<void>,
				close: () => Promise<void>,
			) => {
				await close();
				release();
				await settled();
			},
		],
	] as const)(
		"leaves no acknowledgement pending for a delivery reported processed when held handlers return %s",
		async (_order, finish) => {
			await using harness = await NatsHarness.start();
			const sub = subscription();
			const topology = await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker();
			const probe = new FakeProbe();
			const flume = new Flume({
				namespace: "held",
				broker,
				codec: new JsonCodec(),
				clock: new SystemClock(),
				probe,
			});
			const held = Promise.withResolvers<void>();
			flume.on(topology.manifest.requireSubscription(sub), {
				handle: () => held.promise,
			});
			await flume.start();
			for (let i = 0; i < 3; i++) await flume.emit(sub.topic.name, "a");
			await waitFor(() => probe.handlerInvocations.length === 3);

			await flume.stop();
			await finish(
				held.resolve,
				() =>
					waitFor(
						() =>
							probe.processedCalls.length + probe.ackFailedCalls.length === 3,
					),
				() => broker.close(),
			);

			const address = competingAddress(sub);
			const { num_ack_pending } = await harness.jsm.consumers.info(
				address.stream.name,
				address.durable,
			);
			expect(num_ack_pending).toBe(3 - probe.processedCalls.length);
		},
	);

	it("isolates a refused pull from a sibling on the same connection", async () => {
		await using harness = await NatsHarness.start();
		const sibling = subscription();
		const refused = subscription("deny");
		await harness.provision({ subscriptions: [sibling, refused] });
		const broker = await harness.startBroker({
			user: "restricted",
			pass: "test",
		});
		const denied = await broker.consume(refused, async () => {});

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
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
		});
		const sub = subscription("bind-deny");
		await harness.provision({ subscriptions: [sub] });
		const broker = await harness.startBroker({
			user: "restricted",
			pass: "test",
		});
		const binding = broker.prepare(sub, async () => {});
		await expect(binding).rejects.toBeInstanceOf(ConsumerBindingError);
		await expect(binding).rejects.toMatchObject({ reason: "refused" });
		expect(broker.lifetime.state.status).toBe("running");
	});

	it("retires a denied old reply inbox and resumes siblings while its handler is held", async () => {
		await using server = await ReloadableNats.start();
		await using harness = await NatsHarness.start(
			"shared",
			{ idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS },
			server.url,
		);
		const proxy = await harness.proxy();
		const held = subscription();
		const sibling = subscription();
		await harness.provision({ subscriptions: [held, sibling] });
		const broker = await harness.startBroker(
			{
				servers: proxy.url,
				user: "runtime",
				pass: "test",
				reconnectTimeWait: 250,
				reconnectJitter: 1,
			},
			harness.probe,
			{ concurrency: 1 },
		);

		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const received = Promise.withResolvers<void>();
		const pulls = await harness.observePull(competingAddress(held));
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
			await server.deny(reply, "subscribe");
			proxy.acceptNew();

			await waitFor(() => harness.probe.reconnectedCount > 0);
			await broker.publish(sibling.topic, Uint8Array.of(2));
			await deadline(received.promise, 3000);
			expect(healthy.lifetime.state.status).toBe("running");
			const nextPull = await harness.observePull(competingAddress(held));
			release.resolve();
			const next = await deadline(
				nextPull[Symbol.asyncIterator]().next(),
				3000,
			);
			expect(next.value?.reply).toBeTruthy();
			expect(next.value?.reply).not.toBe(reply);
			expect(blocked.lifetime.state.status).not.toBe("terminal");
			nextPull.unsubscribe();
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
		const sub = subscription("bind-deny");
		await harness.provision({ subscriptions: [sub] });
		const broker = await harness.startBroker(
			{
				servers: proxy.url,
				user: undefined,
				pass: undefined,
				authenticator: usernamePasswordAuthenticator(() => user, "test"),
				reconnectTimeWait: 250,
				reconnectJitter: 1,
			},
			harness.probe,
			{ concurrency: 1 },
		);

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
		let dials = 0;
		const proxy = await harness.proxy(() => dials++);
		const cause = new Error("credential service failed");
		let broken = false;
		const broker = await harness.startBroker(
			{
				servers: proxy.url,
				user: undefined,
				pass: undefined,
				reconnectTimeWait: 250,
				reconnectJitter: 1,
				authenticator: () => {
					if (broken) throw cause;
					return { user: "shared", pass: "test" };
				},
			},
			undefined,
			{ managedReplacement: {} },
		);

		broken = true;
		proxy.sever();

		expect(await broker.lifetime.terminal).toEqual({
			status: "terminal",
			scope: "connection",
			reason: "failed",
			cause,
		});
		expect(dials).toBe(2);
	});

	it("reports both subscriptions when the shared connection ends with both handlers held", async () => {
		await using harness = await NatsHarness.start();
		const proxy = await harness.proxy();
		const firstTopic = uniqueTopic();
		const secondTopic = uniqueTopic();
		const pendingMember = (topic: string, name: string) =>
			new Subscription({
				topic: new Topic(topic),
				name,
				namespace: "held",
				delivery: DeliveryMode.Competing,
				retry: new RetryPolicy({ maxAttempts: 5 }),
				handler: { async handle() {} },
			});
		await harness.provision({
			subscriptions: [
				pendingMember(firstTopic, "a"),
				pendingMember(secondTopic, "b"),
			],
		});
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
			const sub = subscription();
			await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker(
				{ servers: proxy.url, reconnect: false },
				harness.probe,
				{ concurrency: 1 },
			);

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
						competingAddress(sub).stream.name,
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
