import { describe, expect, it } from "bun:test";
import { createServer } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import {
	ConsumerBindingError,
	DeliveredMessage,
	DeliveryMode,
	Flume,
	JsonCodec,
	PublishOutcomeError,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { Throughput, Ticker } from "@joaofnds/throughput";
import {
	BrokerAlreadyConnectedError,
	BrokerNotConnectedError,
	RedisStreamsBroker,
} from "../src";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import {
	BrokerHarness,
	disconnectedOptions,
	fixtureManifest,
	REDIS_URL,
} from "./support/harness";

function subscription(topic = "orders"): Subscription {
	return new Subscription({
		name: "process",
		topic: new Topic(topic),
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
			...disconnectedOptions(),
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
			members: [{ name: "process", maxAttempts: 3 }],
			redis: { url: proxy.url, name },
		});
		proxy.stallOn("XINFO");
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
			members: [{ name: "process", maxAttempts: 3 }],
			redis: { url: proxy.url, name },
		});
		const stop = new AbortController();
		proxy.stallOn("XINFO");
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
			await harness.broker.publish(live.topic, Uint8Array.of(1));
			expect(await harness.streamLength(live.topic)).toBe(1);
		} finally {
			proxy.resume();
		}
	});

	it("rejects a subscription whose reader cannot reach Redis by the bind deadline and leaves no reader behind", async () => {
		const bindDeadlineMs = 300;
		const inheritedRetryCeilingMs = 2199;
		let dials = 0;
		using proxy = await FaultProxy.start(REDIS_URL, () => dials++);
		await using harness = await BrokerHarness.start({
			members: [{ name: "process", maxAttempts: 3 }],
			redis: { url: proxy.url },
			transport: { settlement: { timeoutMs: bindDeadlineMs } },
		});
		const established = proxy.activeConnections;
		const dialsBefore = dials;
		proxy.refuseNew();
		const began = performance.now();

		const [binding] = await Promise.allSettled([
			harness.broker.consume(subscription(), async () => {}),
		]);
		const elapsed = performance.now() - began;
		proxy.acceptNew();
		const attempted = dials;
		await sleep(inheritedRetryCeilingMs + 300);

		expect(binding).toMatchObject({
			status: "rejected",
			reason: { message: "Redis bind deadline elapsed" },
		});
		expect(attempted).toBeGreaterThan(dialsBefore);
		expect(elapsed).toBeGreaterThanOrEqual(bindDeadlineMs);
		expect(elapsed).toBeLessThan(bindDeadlineMs + 200);
		expect(dials).toBe(attempted);
		expect(proxy.activeConnections).toBe(established);
	});

	it("prepares the group without pulling before activation", async () => {
		await using harness = await BrokerHarness.start({
			members: [{ name: "process", maxAttempts: 3 }],
		});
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

	it("releases a broadcast group's socket but retains its entitlement when its throughput ticker fails to stop", async () => {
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
			{
				members: [
					{
						name: "process",
						maxAttempts: 3,
						delivery: "broadcast",
						instanceId: identity,
					},
				],
				instanceId: identity,
				redis: { url: REDIS_URL, name: identity },
			},
			undefined,
			() => throughput,
		);
		throughput = new Throughput(20, 25, ticker);
		const sub = new Subscription({
			...harness.manifest.topics[0].subscriptions[0],
			retry: new RetryPolicy({ maxAttempts: 3 }),
			handler: { async handle() {} },
		});
		const group = harness.group(sub.topic.name, sub.name, {
			instanceId: identity,
		});
		const reader = await harness.broker.consume(sub, (msg) => msg.ack());

		const [stopped] = await Promise.allSettled([reader.stop()]);
		await waitFor(async () => (await harness.clientIds(identity)).length === 1);

		expect(await harness.groupNames(sub.topic.name)).toContain(group);
		expect(await reader.lifetime.terminal).toEqual({ status: "stopped" });
		expect(stopped).toMatchObject({
			status: "rejected",
			reason: { errors: [failure] },
		});
	});

	it("reports a lost reader while the handler is held and its sibling keeps delivering", async () => {
		const name = uniqueTopic();
		await using harness = await BrokerHarness.start({
			topics: ["orders", "sibling"].map((name) => ({
				name,
				subscriptions: [{ name: "process", maxAttempts: 3 }],
			})),
			redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } },
			managedReplacement: { episodeTimeoutMs: 1000 },
		});
		const sub = subscription();
		const sibling = subscription("sibling");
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

	it("lets the host isolate an exhausted reader before any revival", async () => {
		const name = uniqueTopic();
		await using h = await BrokerHarness.start({
			members: [{ name: "jobs", namespace: "orders" }],
			redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } },
		});
		const writers = await h.clientIds(name);
		const decisions: string[] = [];
		const app = new Flume({
			broker: h.broker,
			namespace: "orders",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
			onConsumerEnded(outcome) {
				decisions.push(outcome.status);
				if (
					outcome.status === "stalled" &&
					outcome.recovery === "replace-reader"
				)
					return "isolate";
			},
		});
		const member = h.manifest.topics[0].subscriptions[0];
		const handle = app.on(member, { async handle() {} });
		try {
			await app.start();
			const read = newClient(await h.clientIds(name), writers);
			await h.killClients([read]);
			await waitFor(() => handle.state.status === "terminal");
			expect(decisions).toEqual(["stalled"]);
			expect(handle.state).toMatchObject({
				status: "terminal",
				scope: "subscription",
				reason: "exhausted",
			});
			expect((await h.clientIds(name)).sort()).toEqual(writers.sort());
			await app.emit("orders", "still writable");
		} finally {
			await app.stop();
		}
	});

	it("observes missing topology even while the group has no free handler", async () => {
		await using harness = await BrokerHarness.start({
			members: [{ name: "process", maxAttempts: 3 }],
			healthCheckInterval: 25,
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

	it("keeps a subscription whose competing group was destroyed ended while its sibling delivers and the host keeps running", async () => {
		await using harness = await BrokerHarness.start({
			members: ["audit", "ledger"].map((name) => ({
				name,
				namespace: "billing",
			})),
			healthCheckInterval: 25,
		});
		const app = new Flume({
			broker: harness.broker,
			namespace: "billing",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		const [lost, sibling] = harness.manifest.topics[0].subscriptions;
		const group = harness.group("orders", lost.name, { namespace: "billing" });
		const received = Promise.withResolvers<void>();
		const lostHealth = app.on(lost, { async handle() {} });
		app.on(sibling, {
			async handle() {
				received.resolve();
			},
		});
		let hostEnded = false;
		void app.ended.then(() => {
			hostEnded = true;
		});
		try {
			await app.start();

			await harness.destroyConsumerGroup("orders", group);
			const loss = await lostHealth.terminal;
			await app.emit("orders", "after the loss");
			await received.promise;

			expect(loss).toMatchObject({
				cause: { message: expect.stringMatching(/^NOGROUP /) },
			});
			expect(app.status().subscriptions).toMatchObject([
				{
					name: lost.name,
					state: {
						status: "terminal",
						reason: "missing-topology",
						scope: "subscription",
					},
				},
				{ name: sibling.name, state: { status: "running" } },
			]);
			expect(await harness.groupNames("orders")).toEqual([
				harness.group("orders", sibling.name, { namespace: "billing" }),
			]);
			expect(hostEnded).toBe(false);
		} finally {
			await app.stop();
		}
	});

	it.each(["subscription", "connection"] as const)(
		"reports authentication refusal when the %s reconnects",
		async (scope) => {
			await using admin = await BrokerHarness.start({
				members: [{ name: "process", maxAttempts: 3 }],
			});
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
					members: [{ name: "process", maxAttempts: 3 }],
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
			await using admin = await BrokerHarness.start({
				members: [{ name: "process", maxAttempts: 3 }],
			});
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
					members: [{ name: "process", maxAttempts: 3 }],
					redis: { url: REDIS_URL, username: user, password: "test-only" },
					healthCheckInterval: 25,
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
		await using admin = await BrokerHarness.start({
			members: [{ name: "process", maxAttempts: 3 }],
		});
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
				members: [{ name: "process", maxAttempts: 3 }],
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
			...disconnectedOptions(),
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

	it("returns a typed binding refusal when the role cannot inspect the native group", async () => {
		await using admin = await BrokerHarness.start({
			members: [{ name: "process", maxAttempts: 3 }],
		});
		const user = uniqueTopic();
		await admin.maint.sendCommand([
			"ACL",
			"SETUSER",
			user,
			"on",
			">test-only",
			"~*",
			"+@all",
			"-xinfo|groups",
		]);
		try {
			await using harness = await BrokerHarness.start({
				members: [{ name: "process", maxAttempts: 3 }],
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
			{
				members: ["orders", "receipts"].map((name) => ({
					name,
					namespace: "billing",
				})),
				redis: { url: REDIS_URL, name, socket: { reconnectStrategy: false } },
			},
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
		const topic = "orders";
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

	it("ends the host once with a whole-connection loss and revives no reader afterwards", async () => {
		const replacementDelayMs = 4;
		let dials = 0;
		using proxy = await FaultProxy.start(REDIS_URL, () => dials++);
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				members: ["audit", "ledger"].map((name) => ({
					name,
					namespace: "billing",
				})),
				redis: { url: proxy.url, socket: { reconnectStrategy: false } },
				managedReplacement: {
					initialMs: replacementDelayMs,
					maximumMs: replacementDelayMs,
				},
			},
			probe,
		);
		const app = new Flume({
			broker: harness.broker,
			namespace: "billing",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		for (const member of harness.manifest.topics[0].subscriptions)
			app.on(member, { async handle() {} });
		try {
			await app.start();
			const established = dials;

			proxy.sever();
			const outcome = await app.ended;
			await sleep(500);

			expect(outcome).toMatchObject({
				status: "terminal",
				reason: "exhausted",
				scope: "connection",
				subscription: undefined,
			});
			expect(
				probe.consumerStoppedCalls.map((stop) => stop.group).sort(),
			).toEqual(
				["audit", "ledger"]
					.map((name) =>
						harness.group("orders", name, { namespace: "billing" }),
					)
					.sort(),
			);
			expect(dials).toBe(established);
			expect(proxy.activeConnections).toBe(0);
		} finally {
			await app.stop();
		}
	});

	it("reports one shared writer loss to each held subscription", async () => {
		const name = uniqueTopic();
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				topics: ["orders", "sibling"].map((name) => ({
					name,
					subscriptions: [{ name: "process", maxAttempts: 3 }],
				})),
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
			const second = await hold(subscription("sibling"));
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
		...disconnectedOptions(),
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
		members: [{ name: "process", maxAttempts: 3 }],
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

describe("Redis operations without a connection", () => {
	const manifest = fixtureManifest([
		{ name: "orders", subscriptions: [{ name: "process" }] },
	]);
	const neverConnected = () =>
		new RedisStreamsBroker({
			...disconnectedOptions(manifest),
			redis: { url: REDIS_URL },
		});

	it("refuses a publish with a not-connected cause", async () => {
		const broker = neverConnected();
		try {
			const failure = await broker
				.publish(new Topic("orders"), Buffer.from("event"))
				.catch((error: unknown) => error);

			expect(failure).toBeInstanceOf(PublishOutcomeError);
			expect(failure).toMatchObject({
				outcome: "refused",
				cause: expect.any(BrokerNotConnectedError),
			});
		} finally {
			await broker.close();
		}
	});

	it("rejects a consume as not connected", async () => {
		const broker = neverConnected();
		try {
			const member = manifest.topics[0].subscriptions[0];
			await expect(
				broker.consume(
					new Subscription({
						...member,
						handler: { async handle() {} },
						retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
					}),
					async () => {},
				),
			).rejects.toBeInstanceOf(BrokerNotConnectedError);
		} finally {
			await broker.close();
		}
	});

	it("rejects an ack after the broker closes as unconfirmed and leaves the entry pending", async () => {
		await using h = await BrokerHarness.start({ members: [{ name: "h" }] });
		const member = h.manifest.topics[0].subscriptions[0];
		const received = Promise.withResolvers<DeliveredMessage>();
		await h.broker.consume(
			new Subscription({
				...member,
				handler: { async handle() {} },
				retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			}),
			async (msg) => received.resolve(msg),
		);
		await h.broker.publish(member.topic, Buffer.from("event"));
		const msg = await received.promise;

		await h.broker.close();

		const failure = await msg.ack().catch((error: unknown) => error);
		expect(failure).toBeInstanceOf(SettlementUnconfirmedError);
		expect(await h.pendingCount("orders", h.group("orders", "h"), msg.id)).toBe(
			1,
		);
	});
});

describe("Redis operations after a connected broker loses its connection", () => {
	const subscriptionOf = (h: BrokerHarness) => {
		const member = h.manifest.topics[0].subscriptions[0];
		return new Subscription({
			...member,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
		});
	};

	const loseConnection = async (proxy: FaultProxy, h: BrokerHarness) => {
		proxy.refuseNew();
		proxy.sever();
		await waitFor(() => h.broker.lifetime.state.status === "stalled");
	};

	it("rejects a consume as not connected", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		await using h = await BrokerHarness.start({
			members: [{ name: "h" }],
			redis: { url: proxy.url },
		});
		await loseConnection(proxy, h);

		await expect(
			h.broker.consume(subscriptionOf(h), async () => {}),
		).rejects.toBeInstanceOf(BrokerNotConnectedError);
	});

	it("rejects a held delivery's ack as unconfirmed and leaves the entry pending after the connection returns", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		await using h = await BrokerHarness.start({
			members: [{ name: "h" }],
			redis: { url: proxy.url },
		});
		const sub = subscriptionOf(h);
		const received = Promise.withResolvers<DeliveredMessage>();
		const release = Promise.withResolvers<void>();
		await h.broker.consume(sub, async (msg) => {
			received.resolve(msg);
			await release.promise;
		});
		await h.broker.publish(sub.topic, Buffer.from("event"));
		const msg = await received.promise;
		await loseConnection(proxy, h);

		try {
			const failure = await msg.ack().catch((error: unknown) => error);
			proxy.acceptNew();
			await waitFor(() => h.broker.lifetime.state.status === "running", {
				timeout: 15000,
			});

			expect(failure).toBeInstanceOf(SettlementUnconfirmedError);
			expect(
				await h.pendingCount(
					sub.topic.name,
					h.group(sub.topic.name, sub.name),
					msg.id,
				),
			).toBe(1);
		} finally {
			release.resolve();
		}
	});
});
