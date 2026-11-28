import { expect, it, spyOn } from "bun:test";
import { Socket } from "node:net";
import {
	ConsumerBindingError,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { BrokerHarness, REDIS_URL } from "./support/harness";

function subscription() {
	return new Subscription({
		name: "worker",
		topic: new Topic("orders"),
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		handler: { async handle() {} },
	});
}
const deliver = async () => {};

it("bounds prepared readers and both writer lanes to sixteen physical handles", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	let latest: Socket | undefined;
	const socket = {
		host: "127.0.0.1",
		port: Number(new URL(proxy.url).port),
		construct(this: Socket, ready: () => void) {
			latest = this;
			ready();
		},
	};
	await using fixture = await BrokerHarness.start({
		members: [{ name: "worker", maxAttempts: 1 }],
		redis: { socket },
	});
	const readers = [];
	for (let i = 0; i < 14; i++)
		readers.push(await fixture.broker.prepare(subscription(), deliver));
	expect(proxy.activeConnections).toBe(16);

	await expect(
		fixture.broker.prepare(subscription(), deliver),
	).rejects.toBeInstanceOf(ConsumerBindingError);
	expect(proxy.activeConnections).toBe(16);

	const lastSocket = latest;
	if (!lastSocket) throw new Error("Reader socket was not captured");
	const close = spyOn(lastSocket, "destroy").mockImplementation(
		() => lastSocket,
	);
	const stopped = readers[13].stop();
	try {
		await waitFor(() => close.mock.calls.length > 0);
		await expect(
			fixture.broker.prepare(subscription(), deliver),
		).rejects.toBeInstanceOf(ConsumerBindingError);
		expect(proxy.activeConnections).toBe(16);
	} finally {
		close.mockRestore();
		lastSocket.destroy();
		await stopped;
	}
	await fixture.broker.prepare(subscription(), deliver);
	await waitFor(() => proxy.activeConnections === 16);
});

it("refuses excess concurrent preparation before any additional TCP connection is accepted", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using fixture = await BrokerHarness.start({
		members: [{ name: "worker", maxAttempts: 1 }],
		redis: { url: proxy.url },
	});
	proxy.stallOn("XINFO");
	const results = Array.from({ length: 20 }, () =>
		fixture.broker.prepare(subscription(), deliver).then(
			() => true,
			() => false,
		),
	);
	try {
		await waitFor(() => proxy.isStalled && proxy.activeConnections >= 16);
		expect(proxy.activeConnections).toBe(16);
	} finally {
		proxy.resume();
	}
	expect((await Promise.all(results)).filter(Boolean)).toHaveLength(14);
	expect(proxy.activeConnections).toBe(16);
});

it("holds a stopped reader's place until its overlapping replacement resolver has retired", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	const name = uniqueTopic();
	let hold = false;
	const pending: Array<() => void> = [];
	await using fixture = await BrokerHarness.start({
		members: [{ name: "worker", maxAttempts: 1 }],
		redis: {
			name,
			socket: {
				host: "reader.local",
				port: Number(new URL(proxy.url).port),
				reconnectStrategy: false,
				lookup(_host, options, done) {
					if (hold) {
						pending.push(() => done(new Error("cancelled"), "", 4));
						return;
					}
					if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
					else done(null, "127.0.0.1", 4);
				},
			},
		},
		managedReplacement: { initialMs: 4, maximumMs: 4 },
	});
	for (let i = 0; i < 13; i++)
		await fixture.broker.prepare(subscription(), deliver);
	const reader = await fixture.broker.consume(subscription(), deliver);
	await waitFor(
		async () =>
			(await fixture.idsByLastCommand(name, "xreadgroup")).length === 1,
	);
	hold = true;
	try {
		await fixture.killClients(
			await fixture.idsByLastCommand(name, "xreadgroup"),
		);
		await waitFor(() => pending.length === 1);
		const stopped = reader.stop();
		await expect(
			fixture.broker.prepare(subscription(), deliver),
		).rejects.toBeInstanceOf(ConsumerBindingError);
		expect(pending).toHaveLength(1);
		expect(proxy.activeConnections).toBe(15);

		hold = false;
		pending.shift()?.();
		await stopped;
		await fixture.broker.prepare(subscription(), deliver);
		expect(proxy.activeConnections).toBe(16);
	} finally {
		hold = false;
		for (const release of pending) release();
	}
});

it("reports the reader episode timeout while the predecessor still owns its native socket", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	let latest: Socket | undefined;
	let dials = 0;
	const socket = {
		host: "127.0.0.1",
		port: Number(new URL(proxy.url).port),
		construct(this: Socket, ready: () => void) {
			dials++;
			latest = this;
			ready();
		},
	};
	await using fixture = await BrokerHarness.start({
		members: [{ name: "worker", maxAttempts: 1 }],
		redis: { socket },
		managedReplacement: { initialMs: 4, maximumMs: 4, episodeTimeoutMs: 1000 },
	});
	for (let i = 0; i < 13; i++)
		await fixture.broker.prepare(subscription(), deliver);
	const reader = await fixture.broker.prepare(subscription(), deliver);
	const predecessor = latest;
	if (!predecessor) throw new Error("Missing native reader socket");
	const close = spyOn(predecessor, "destroy").mockImplementation(
		() => predecessor,
	);
	try {
		proxy.stallOn("XREADGROUP");
		await reader.activate();
		await waitFor(() => proxy.isStalled);
		await waitFor(() => close.mock.calls.length > 0, { timeout: 7000 });
		await waitFor(() => reader.lifetime.state.status === "terminal", {
			timeout: 1800,
		});
		expect(await reader.lifetime.terminal).toMatchObject({
			status: "terminal",
			reason: "exhausted",
			cause: { reason: "episode-timeout" },
		});
		expect(proxy.activeConnections).toBe(16);
		expect(dials).toBe(16);
		await expect(
			fixture.broker.prepare(subscription(), deliver),
		).rejects.toBeInstanceOf(ConsumerBindingError);
	} finally {
		close.mockRestore();
		predecessor.destroy();
		proxy.resume();
		await reader.stop();
	}
	await fixture.broker.prepare(subscription(), deliver);
	expect(proxy.activeConnections).toBe(16);
});

it("retains a reader's admission through its armed native retry beyond the broker shutdown deadline", async () => {
	const name = uniqueTopic();
	const armed = Promise.withResolvers<void>();
	let failing = false;
	let resolutions = 0;
	await using fixture = await BrokerHarness.start({
		members: [{ name: "worker", maxAttempts: 1 }],
		redis: {
			name,
			socket: {
				host: "db.local",
				port: Number(new URL(REDIS_URL).port),
				lookup(_host, options, done) {
					resolutions++;
					if (failing) {
						queueMicrotask(() =>
							done(
								Object.assign(new Error("retry"), { code: "EAI_AGAIN" }),
								"",
								4,
							),
						);
						return;
					}
					if (options.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
					else done(null, "127.0.0.1", 4);
				},
				reconnectStrategy(retries) {
					if (retries === 1) setImmediate(armed.resolve);
					return 600;
				},
			},
		},
		transport: { settlement: { timeoutMs: 100 } },
	});
	for (let i = 0; i < 13; i++)
		await fixture.broker.prepare(subscription(), deliver);
	const reader = await fixture.broker.consume(subscription(), deliver);
	await waitFor(
		async () =>
			(await fixture.idsByLastCommand(name, "xreadgroup")).length === 1,
	);
	failing = true;
	await fixture.killClients(await fixture.idsByLastCommand(name, "xreadgroup"));
	await armed.promise;
	failing = false;
	const before = resolutions;
	const stopped = reader.stop();
	await expect(
		fixture.broker.prepare(subscription(), deliver),
	).rejects.toBeInstanceOf(ConsumerBindingError);
	await expect(fixture.broker.close()).rejects.toThrow("shutdown deadline");
	await expect(fixture.broker.connect()).rejects.toThrow();
	await stopped;
	await waitFor(() => fixture.broker.lifetime.state.status === "stopped");
	expect(resolutions).toBe(before);
	await fixture.broker.connect();
	expect(resolutions).toBe(before + 2);
});
