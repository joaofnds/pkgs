import { describe, expect, it } from "bun:test";
import { createServer } from "node:net";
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
import { FaultProxy } from "@joaofnds/flume-test-support";
import { Throughput, Ticker } from "@joaofnds/throughput";
import { BrokerAlreadyConnectedError, RedisStreamsBroker } from "../src";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";

function subscription(): Subscription {
	return new Subscription({
		name: "process",
		topic: new Topic(uniqueTopic()),
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

function newClient(
	ids: readonly string[],
	previous: readonly string[],
): string {
	const added = ids.filter((id) => !previous.includes(id));
	expect(added).toHaveLength(1);
	return added[0];
}

describe("Redis connection ownership", () => {
	it("closes a dial held in its handshake and waits for its socket to leave", async () => {
		const handshake = Promise.withResolvers<void>();
		const disconnected = Promise.withResolvers<void>();
		await using server = createServer((socket) => {
			socket.on("data", () => handshake.resolve());
			socket.on("close", () => disconnected.resolve());
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		const address = server.address();
		if (typeof address !== "object" || !address)
			throw new Error("TCP fixture did not bind");
		const broker = new RedisStreamsBroker({
			redis: { socket: { host: "127.0.0.1", port: address.port } },
		});
		const connecting = broker.connect();
		const settled = Promise.allSettled([connecting]);
		try {
			await handshake.promise;
			await Promise.all([broker.close(), broker.close()]);
			expect((await settled)[0].status).toBe("rejected");
			await disconnected.promise;
			expect(broker.lifetime.state.status).toBe("stopped");
		} finally {
			await broker.close();
		}
	});

	it("rolls back a reader held in registration without waiting for a Redis reply", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		const name = uniqueTopic();
		await using harness = await BrokerHarness.start({
			redis: { url: proxy.url, name },
		});
		proxy.stallOn("XGROUP");
		const binding = harness.broker.prepare(subscription(), async () => {});
		const settled = Promise.allSettled([binding]);
		try {
			await waitFor(() => proxy.isStalled);
			expect(await harness.clientIds(name)).toHaveLength(2);
			await harness.broker.close();
			expect((await settled)[0].status).toBe("rejected");
			proxy.resume();
			await waitFor(async () => (await harness.clientIds(name)).length === 0);
		} finally {
			proxy.resume();
		}
	});

	it("aborts a pending subscription without closing its shared broker", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		const name = uniqueTopic();
		await using harness = await BrokerHarness.start({
			redis: { url: proxy.url, name },
		});
		const stop = new AbortController();
		proxy.stallOn("XGROUP");
		const opening = harness.broker.prepare(
			subscription(),
			async () => {},
			stop.signal,
		);
		const settled = Promise.allSettled([opening]);
		try {
			await waitFor(() => proxy.isStalled);
			expect(await harness.clientIds(name)).toHaveLength(2);
			stop.abort();
			expect((await settled)[0].status).toBe("rejected");
			await waitFor(async () => (await harness.clientIds(name)).length === 1);
			proxy.resume();
			const live = subscription();
			await harness.provision(live.topic);
			await harness.broker.publish(live.topic, Uint8Array.of(1));
			expect(await harness.streamLength(live.topic)).toBe(1);
		} finally {
			proxy.resume();
		}
	});

	it("prepares the group without pulling before activation", async () => {
		await using harness = await BrokerHarness.start();
		const sub = subscription();
		const handled = Promise.withResolvers<void>();
		const reader = await harness.broker.prepare(sub, async (msg) => {
			await msg.ack();
			handled.resolve();
		});
		await harness.broker.publish(sub.topic, Uint8Array.of(1));
		const groups = await harness.maint.xInfoGroups(harness.stream(sub.topic));
		expect(
			groups.find(
				(group) =>
					String(group.name) === harness.group(sub.topic.name, sub.name),
			),
		).toMatchObject({ pending: 0, lag: 1 });
		expect(reader.lifetime.state.status).toBe("starting");
		await reader.activate();
		await handled.promise;
		await reader.stop();
		expect(await reader.lifetime.terminal).toEqual({ status: "stopped" });
	});

	it("releases a broadcast group's resources when its throughput ticker fails to stop", async () => {
		const failure = new Error("ticker stop failed");
		const ticker: Ticker = {
			start() {},
			stop() {
				throw failure;
			},
		};
		const identity = uniqueTopic();
		let throughput = new Throughput(20, 25);
		await using harness = await BrokerHarness.start(
			{ instanceId: identity, redis: { url: REDIS_URL, name: identity } },
			undefined,
			() => throughput,
		);
		throughput = new Throughput(20, 25, ticker);
		const sub = new Subscription({
			...subscription(),
			delivery: DeliveryMode.Broadcast,
		});
		const group = harness.group(sub.topic.name, sub.name, {
			instanceId: identity,
		});
		const reader = await harness.broker.consume(sub, (msg) => msg.ack());

		const [stopped] = await Promise.allSettled([reader.stop()]);
		await waitFor(async () => (await harness.clientIds(identity)).length === 1);

		expect(await harness.groupNames(sub.topic.name)).not.toContain(group);
		expect(await reader.lifetime.terminal).toEqual({ status: "stopped" });
		expect(stopped).toMatchObject({
			status: "rejected",
			reason: { errors: [failure] },
		});
	});

	it("reports a lost reader while the handler is held and its sibling keeps delivering", async () => {
		const name = uniqueTopic();
		await using harness = await BrokerHarness.start({
			redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } },
		});
		const sub = subscription();
		const sibling = subscription();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const processed = Promise.withResolvers<void>();
		const writer = await harness.clientIds(name);
		const handle = await harness.broker.consume(sub, async () => {
			entered.resolve();
			await release.promise;
		});
		const reader = newClient(await harness.clientIds(name), writer);
		const healthy = await harness.broker.consume(sibling, async (msg) => {
			await msg.ack();
			processed.resolve();
		});
		try {
			await harness.broker.publish(sub.topic, Uint8Array.of(1));
			await entered.promise;
			await harness.killClients([reader]);
			expect(await handle.lifetime.terminal).toMatchObject({
				status: "terminal",
				reason: "exhausted",
				scope: "subscription",
			});
			await harness.broker.publish(sibling.topic, Uint8Array.of(2));
			await processed.promise;
			expect(healthy.lifetime.state.status).toBe("running");
		} finally {
			release.resolve();
		}
	});

	it("detects a lost held group while another subscription cannot write its heartbeat", async () => {
		await using admin = await BrokerHarness.start();
		const user = uniqueTopic();
		const probe = new RecordingBrokerProbe();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		await admin.maint.sendCommand([
			"ACL",
			"SETUSER",
			user,
			"on",
			">test-only",
			"~*",
			"+@all",
		]);
		try {
			await using harness = await BrokerHarness.start(
				{
					redis: { url: REDIS_URL, username: user, password: "test-only" },
					broadcast: { heartbeatInterval: 25, heartbeatTtl: 1000 },
				},
				probe,
			);
			const active = subscription();
			const held = await harness.broker.consume(active, async () => {
				entered.resolve();
				await release.promise;
			});
			await harness.broker.consume(
				new Subscription({
					...subscription(),
					delivery: DeliveryMode.Broadcast,
				}),
				async (msg) => msg.ack(),
			);
			await harness.broker.publish(active.topic, Uint8Array.of(1));
			await entered.promise;
			await admin.maint.sendCommand(["ACL", "SETUSER", user, "-set"]);
			await waitFor(() => probe.heartbeatFailures.length > 0);
			await admin.destroyConsumerGroup(
				active.topic.name,
				admin.group(active.topic.name, active.name),
			);
			expect(await held.lifetime.terminal).toMatchObject({
				status: "terminal",
				reason: "missing-topology",
			});
		} finally {
			release.resolve();
			await admin.maint.sendCommand(["ACL", "DELUSER", user]);
		}
	});
	it("observes missing topology even while the group has no free handler", async () => {
		await using harness = await BrokerHarness.start({
			broadcast: { heartbeatInterval: 25, heartbeatTtl: 1000 },
		});
		const sub = subscription();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const reader = await harness.broker.consume(sub, async () => {
			entered.resolve();
			await release.promise;
		});
		try {
			await harness.broker.publish(sub.topic, Uint8Array.of(1));
			await entered.promise;
			await harness.destroyConsumerGroup(
				sub.topic.name,
				harness.group(sub.topic.name, sub.name),
			);
			expect(await reader.lifetime.terminal).toMatchObject({
				status: "terminal",
				reason: "missing-topology",
				scope: "subscription",
			});
			expect(harness.broker.lifetime.state.status).toBe("running");
		} finally {
			release.resolve();
		}
	});

	it.each(["subscription", "connection"] as const)(
		"reports authentication refusal when the %s reconnects",
		async (scope) => {
			await using admin = await BrokerHarness.start();
			const user = uniqueTopic();
			const name = uniqueTopic();
			await admin.maint.sendCommand([
				"ACL",
				"SETUSER",
				user,
				"on",
				">old-password",
				"~*",
				"+@all",
			]);
			try {
				await using harness = await BrokerHarness.start({
					redis: {
						url: REDIS_URL,
						username: user,
						password: "old-password",
						name,
					},
				});
				const writer = await harness.clientIds(name);
				const sub = subscription();
				const handle = await harness.broker.consume(sub, async (msg) =>
					msg.ack(),
				);
				const reader = newClient(await harness.clientIds(name), writer);
				await admin.maint.sendCommand([
					"ACL",
					"SETUSER",
					user,
					"resetpass",
					">new-password",
				]);
				await admin.killClients(scope === "subscription" ? [reader] : writer);
				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					reason: "refused",
					scope,
				});
				expect(harness.broker.lifetime.state.status).toBe(
					scope === "subscription" ? "running" : "terminal",
				);
			} finally {
				await admin.maint.sendCommand(["ACL", "DELUSER", user]);
			}
		},
	);

	it.each(["XREADGROUP", "XPENDING"] as const)(
		"isolates an explicit %s permission refusal",
		async (operation) => {
			await using admin = await BrokerHarness.start();
			const user = uniqueTopic();
			const release = Promise.withResolvers<void>();
			await admin.maint.sendCommand([
				"ACL",
				"SETUSER",
				user,
				"on",
				">test-only",
				"~*",
				"+@all",
				`-${operation}`,
			]);
			try {
				await using harness = await BrokerHarness.start({
					redis: { url: REDIS_URL, username: user, password: "test-only" },
					broadcast: { heartbeatInterval: 25, heartbeatTtl: 1000 },
				});
				const sub = subscription();
				const handle = await harness.broker.consume(sub, () => release.promise);
				await harness.broker.publish(sub.topic, Uint8Array.of(1));
				await waitFor(() => handle.lifetime.state.status === "terminal", {
					timeout: 1000,
					message: `${operation} refusal must terminate the affected subscription`,
				});
				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					scope: "subscription",
					reason: "refused",
				});
				expect(harness.broker.lifetime.state.status).toBe("running");
			} finally {
				release.resolve();
				await admin.maint.sendCommand(["ACL", "DELUSER", user]);
			}
		},
	);

	it("rejects a reader's first handshake after the writer's credentials rotate", async () => {
		await using admin = await BrokerHarness.start();
		const user = uniqueTopic();
		await admin.maint.sendCommand([
			"ACL",
			"SETUSER",
			user,
			"on",
			">before",
			"~*",
			"+@all",
		]);
		try {
			await using harness = await BrokerHarness.start({
				redis: { url: REDIS_URL, username: user, password: "before" },
			});
			await admin.maint.sendCommand([
				"ACL",
				"SETUSER",
				user,
				"resetpass",
				">after",
			]);
			const [binding] = await Promise.allSettled([
				harness.broker.prepare(subscription(), async () => {}),
			]);
			expect(binding).toMatchObject({
				status: "rejected",
				reason: { name: ConsumerBindingError.name, reason: "refused" },
			});
			expect(harness.broker.lifetime.state.status).toBe("running");
		} finally {
			await admin.maint.sendCommand(["ACL", "DELUSER", user]);
		}
	});

	it("ends a refused writer lifetime without disclosing the connection URL", async () => {
		const broker = new RedisStreamsBroker({
			redis: {
				url: "rediss://account:fixture-secret@localhost:6379",
				socket: { tls: false },
			},
		});
		const [connection] = await Promise.allSettled([broker.connect()]);
		expect(connection).toMatchObject({
			status: "rejected",
			reason: { name: "InvalidFlumeConfigurationError" },
		});
		expect(await broker.lifetime.terminal).toMatchObject({
			status: "terminal",
			reason: "refused",
			scope: "connection",
			cause: { message: expect.not.stringContaining("fixture-secret") },
		});
		await broker.close();
	});

	it("returns a typed binding refusal when the role cannot register a group", async () => {
		await using admin = await BrokerHarness.start();
		const user = uniqueTopic();
		await admin.maint.sendCommand([
			"ACL",
			"SETUSER",
			user,
			"on",
			">test-only",
			"~*",
			"+@all",
			"-xgroup",
		]);
		try {
			await using harness = await BrokerHarness.start({
				redis: { url: REDIS_URL, username: user, password: "test-only" },
			});
			const [binding] = await Promise.allSettled([
				harness.broker.prepare(subscription(), async () => {}),
			]);
			expect(binding).toMatchObject({
				status: "rejected",
				reason: {
					name: ConsumerBindingError.name,
					reason: "refused",
					cause: { message: expect.stringContaining("NOPERM") },
				},
			});
		} finally {
			await admin.maint.sendCommand(["ACL", "DELUSER", user]);
		}
	});

	it("reports both consumers when the Flume host stops on a writer fault", async () => {
		const name = uniqueTopic();
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{ redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } } },
			probe,
		);
		const writer = await harness.clientIds(name);
		const flume = new Flume({
			broker: harness.broker,
			namespace: "billing",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		const release = Promise.withResolvers<void>();
		const topic = uniqueTopic();
		function register(name: string) {
			const entered = Promise.withResolvers<void>();
			const health = flume.on(topic, name, {
				async handle() {
					entered.resolve();
					await release.promise;
				},
			});
			return { health, entered: entered.promise };
		}
		const first = register("orders");
		const second = register("receipts");
		try {
			await flume.start();
			await flume.emit(topic, "payment");
			await Promise.all([first.entered, second.entered]);
			await harness.killClients(writer);
			const terminal = {
				status: "terminal",
				reason: "exhausted",
				scope: "connection",
			};
			expect(await first.health.terminal).toMatchObject(terminal);
			expect(await second.health.terminal).toMatchObject(terminal);
			expect(await flume.ended).toMatchObject(terminal);
			expect(probe.consumerStoppedCalls).toHaveLength(2);
		} finally {
			release.resolve();
			await flume.stop();
		}
	});

	it("reports one shared writer loss to each held subscription", async () => {
		const name = uniqueTopic();
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } },
			},
			probe,
		);
		const writer = await harness.clientIds(name);
		expect(writer).toHaveLength(1);
		const release = Promise.withResolvers<void>();
		async function hold(sub: Subscription) {
			const entered = Promise.withResolvers<void>();
			const handle = await harness.broker.consume(sub, async () => {
				entered.resolve();
				await release.promise;
			});
			await harness.broker.publish(sub.topic, Uint8Array.of(1));
			await entered.promise;
			return handle;
		}
		try {
			const first = await hold(subscription());
			const second = await hold(subscription());
			first.lifetime.observeTerminal(() => second.stop());
			await harness.killClients(writer);
			const failure = {
				status: "terminal",
				reason: "exhausted",
				scope: "connection",
			};
			expect(await harness.broker.lifetime.terminal).toMatchObject(failure);
			expect(await first.lifetime.terminal).toMatchObject(failure);
			expect(await second.lifetime.terminal).toMatchObject(failure);
			expect(probe.consumerStoppedCalls).toHaveLength(2);
		} finally {
			release.resolve();
		}
	});
});

it("returns the connection deadline while a revoked DNS operation still prevents reopening", async () => {
	const pending: Array<() => void> = [];
	const broker = new RedisStreamsBroker({
		redis: {
			socket: {
				host: "blocked.invalid",
				port: 1,
				lookup(_host, _options, done) {
					pending.push(() => done(new Error("finished"), "", 4));
				},
			},
		},
		transport: { publish: { timeoutMs: 100 }, settlement: { timeoutMs: 2000 } },
	});
	try {
		const began = performance.now();
		const connected = broker.connect();
		await expect(connected).rejects.toThrow();
		expect(performance.now() - began).toBeLessThan(1000);
		expect(pending.length).toBe(2);
		await expect(broker.connect()).rejects.toBeInstanceOf(
			BrokerAlreadyConnectedError,
		);
	} finally {
		for (const finish of pending) finish();
		await broker.close().catch(() => {});
	}
});

it("refuses a managed reader whose native strategy is invalid on its first DNS failure", async () => {
	const name = uniqueTopic();
	let refusing = false;
	let starts = 0;
	await using fixture = await BrokerHarness.start({
		redis: {
			name,
			socket: {
				host: "reader.local",
				port: Number(new URL(REDIS_URL).port),
				lookup(_host, options, done) {
					if (refusing) {
						starts++;
						queueMicrotask(() =>
							done(
								Object.assign(new Error("temporary lookup failure"), {
									code: "EAI_AGAIN",
								}),
								"",
								4,
							),
						);
						return;
					}
					if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
					else done(null, "127.0.0.1", 4);
				},
				reconnectStrategy(_attempt, cause) {
					return "code" in cause && cause.code === "EAI_AGAIN" ? NaN : false;
				},
			},
		},
		managedReplacement: { initialMs: 4, maximumMs: 4 },
	});
	const sub = subscription();
	const reader = await fixture.broker.consume(sub, async () => {});
	await waitFor(
		async () =>
			(await fixture.idsByLastCommand(name, "xreadgroup")).length === 1,
	);
	refusing = true;
	await fixture.killClients(await fixture.idsByLastCommand(name, "xreadgroup"));
	expect(await reader.lifetime.terminal).toMatchObject({
		status: "terminal",
		reason: "refused",
		scope: "subscription",
		cause: { originalError: { name: "InvalidFlumeConfigurationError" } },
	});
	expect(starts).toBe(1);
	refusing = false;
	const received = Promise.withResolvers<void>();
	const next = await fixture.broker.consume(sub, async (msg) => {
		await msg.ack();
		received.resolve();
	});
	await fixture.broker.publish(sub.topic, Uint8Array.of(1));
	await received.promise;
	await next.stop();
});
