import { expect, it } from "bun:test";
import {
	DEFAULT_MAX_ATTEMPTS,
	DeliveryMode,
	Flume,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
	TopologyMismatchError,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { competingAddress } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

function subscription() {
	return new Subscription({
		topic: new Topic(uniqueTopic()),
		namespace: "service",
		name: "capacity",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: DEFAULT_MAX_ATTEMPTS }),
		delivery: DeliveryMode.Competing,
	});
}

it("rejects a registered lease that contradicts the native fixed AckWait before provisioning", async () => {
	await using harness = await NatsHarness.start();
	const sub = new Subscription({
		...subscription(),
		execution: { leaseMs: 45000 },
	});
	await expect(
		harness.provision({ subscriptions: [sub] }),
	).rejects.toBeInstanceOf(TopologyMismatchError);
});

it("reports one bounded fallback for repeated invalid raw NAK hook results", async () => {
	const owners: string[] = [];
	await using harness = await NatsHarness.start();
	const sub = new Subscription({
		...subscription(),
		retryDelay: { initialMs: 20, maximumMs: 40 },
		hookRevision: "v1",
		backoff: ({ owner }) => {
			owners.push(owner);
			return NaN;
		},
	});
	await harness.provision({ subscriptions: [sub] });
	const broker = await harness.startBroker();
	const completed = Promise.withResolvers<void>();
	await broker.consume(sub, async (msg) => {
		if (msg.deliveryCount < 3) await msg.nack();
		else {
			await msg.ack();
			completed.resolve();
		}
	});
	await broker.publish(sub.topic, Uint8Array.of(1));
	await completed.promise;
	expect(harness.probe.retryFallbacks).toEqual([
		{ owner: sub.parkingTopic().key(), reason: "invalid-delay" },
	]);
	expect(Object.isFrozen(harness.probe.retryFallbacks[0])).toBe(true);
	expect(owners).toEqual([sub.parkingTopic().key(), sub.parkingTopic().key()]);
});

it("reports the held execution slot until the original host returns across replacement", async () => {
	await using harness = await NatsHarness.start();
	const sub = new Subscription({
		...subscription(),
		execution: { slots: 1, handlerDeadlineMs: 100 },
	});
	await harness.provision({ subscriptions: [sub] });
	const first = await harness.startBroker();
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const handle = await first.consume(sub, async (msg) => {
		expect(msg.execution).toBeDefined();
		expect(msg.execution).not.toHaveProperty("handlerFinished");
		entered.resolve();
		await released.promise;
	});
	try {
		await first.publish(sub.topic, Uint8Array.of(1));
		await entered.promise;
		await waitFor(() => handle.lifetime.state.status === "stalled");
		await handle.stop();
		const next = await harness.startBroker();
		const processed = Promise.withResolvers<void>();
		const replacement = await next.consume(sub, async (msg) => {
			await msg.ack();
			processed.resolve();
		});
		expect(replacement.lifetime.state.status).toBe("stalled");
		await next.publish(sub.topic, Uint8Array.of(2));
		const address = competingAddress(sub);
		expect(
			(await harness.jsm.consumers.info(address.stream.name, address.durable))
				.num_ack_pending,
		).toBe(1);
		released.resolve();
		await processed.promise;
		expect(replacement.lifetime.state.status).toBe("running");
		expect(
			harness.probe.consumerStalledCalls.filter(
				(s) => s.reason === "execution_slots",
			),
		).toHaveLength(2);
	} finally {
		released.resolve();
	}
});

it("keeps a full binding alive while a pending ACK owns the sole control credit", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	const sub = new Subscription({ ...subscription(), execution: { slots: 1 } });
	await harness.provision({ subscriptions: [sub] });
	const proxy = await harness.proxy();
	const broker = await harness.startBroker({ servers: proxy.url }, undefined, {
		transport: { settlement: { timeoutMs: 3000, maxCount: 1 } },
	});
	const completed = Promise.withResolvers<void>();
	const handle = await broker.consume(sub, async (msg) => {
		await msg.ack();
		completed.resolve();
	});
	const held = proxy.stallOn("+ACK");
	await broker.publish(sub.topic, Uint8Array.of(1));
	await held;
	try {
		// Keep the ACK outstanding beyond the 1 s finite-pull inspection tick.
		await new Promise<void>((done) => setTimeout(done, 1250));
		expect(handle.lifetime.state.status).toBe("running");
	} finally {
		proxy.resume();
	}
	await completed.promise;
	const address = competingAddress(sub);
	expect(
		(await harness.jsm.consumers.info(address.stream.name, address.durable))
			.num_ack_pending,
	).toBe(0);
});

it("ends a full binding whose durable is deleted after its pending ACK frees the sole control credit", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	const sub = new Subscription({ ...subscription(), execution: { slots: 1 } });
	await harness.provision({ subscriptions: [sub] });
	const proxy = await harness.proxy();
	const broker = await harness.startBroker({ servers: proxy.url }, undefined, {
		transport: { settlement: { timeoutMs: 3000, maxCount: 1 } },
	});
	const acked = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const handle = await broker.consume(sub, async (msg) => {
		await msg.ack();
		acked.resolve();
		await release.promise;
	});
	const held = proxy.stallOn("+ACK");
	await broker.publish(sub.topic, Uint8Array.of(1));
	await held;
	try {
		// Keep the ACK outstanding beyond the 1 s finite-pull inspection tick.
		await new Promise<void>((done) => setTimeout(done, 1250));
		proxy.resume();
		await acked.promise;
		const address = competingAddress(sub);
		await harness.jsm.consumers.delete(address.stream.name, address.durable);

		expect(await handle.lifetime.terminal).toMatchObject({
			status: "terminal",
			reason: "missing-topology",
		});
	} finally {
		proxy.resume();
		release.resolve();
	}
});

it("delivers fresh work below MaxAckPending and reports a backlog held at the registered threshold", async () => {
	await using harness = await NatsHarness.start("shared", {
		idleHeartbeat: 500,
	});
	const sub = subscription();
	await harness.provision({ subscriptions: [sub] });
	const address = competingAddress(sub);
	const durable = await harness.js.consumers.get(
		address.stream.name,
		address.durable,
	);
	const limit = (await durable.info()).config.max_ack_pending;
	if (limit !== 1000)
		throw new Error("expected the qualified MaxAckPending of 1000");
	const below = limit - 1;
	for (let i = 0; i < below; i += 16) {
		await Promise.all(
			Array.from({ length: Math.min(16, below - i) }, () =>
				harness.js.publish(address.subject, Uint8Array.of(0)),
			),
		);
	}
	const seeded = await durable.fetch({ max_messages: below, expires: 5000 });
	let deferred = 0;
	for await (const msg of seeded) {
		msg.nak(60000);
		deferred++;
	}
	expect(deferred).toBe(below);
	expect((await durable.info()).num_ack_pending).toBe(below);
	const broker = await harness.startBroker();
	const first = Promise.withResolvers<void>();
	const atLimit = Promise.withResolvers<void>();
	const resumed = Promise.withResolvers<void>();
	const handle = await broker.consume(sub, async (msg) => {
		if (msg.body[0] === 2 && msg.deliveryCount === 1) {
			await msg.nack(4500);
			atLimit.resolve();
			return;
		}
		await msg.ack();
		if (msg.body[0] === 1) first.resolve();
		if (msg.body[0] === 3) resumed.resolve();
	});
	const began = performance.now();
	await broker.publish(sub.topic, Uint8Array.of(1));
	await first.promise;
	expect(performance.now() - began).toBeLessThan(1000);
	await broker.publish(sub.topic, Uint8Array.of(2));
	await atLimit.promise;
	await broker.publish(sub.topic, Uint8Array.of(3));
	await waitFor(() => handle.lifetime.state.status === "stalled", {
		timeout: 3000,
	});
	const observed = await durable.info();
	expect(observed.num_ack_pending).toBe(limit);
	expect(observed.num_pending).toBe(1);
	expect(
		harness.probe.consumerStalledCalls.filter(
			(s) => s.reason === "max_ack_pending",
		),
	).toHaveLength(1);
	await resumed.promise;
	expect(handle.lifetime.state.status).toBe("running");
}, 15000);

it("measures first failure to confirmed parking under the default five-attempt curve", async () => {
	await using harness = await NatsHarness.start();
	const sub = subscription();
	const topology = await harness.provision({ subscriptions: [sub] });
	const parked = Promise.withResolvers<number>();
	const probe = new FakeProbe();
	probe.deadLettered = () => parked.resolve(performance.now());
	const app = new Flume({
		namespace: "service",
		broker: await harness.startBroker(),
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	const calls: number[] = [];
	app.on(topology.manifest.requireSubscription(sub), {
		async handle() {
			calls.push(performance.now());
			throw new Error("always fails");
		},
	});
	await app.start();
	try {
		await app.emit(sub.topic.name, new JsonRecord([["test", "default"]]));
		const elapsed = Math.round((await parked.promise) - calls[0]);
		expect(calls).toHaveLength(5);
		expect(elapsed).toBeGreaterThanOrEqual(15495);
		const address = competingAddress(sub);
		expect(
			(await harness.jsm.consumers.info(address.stream.name, address.durable))
				.ack_floor.stream_seq,
		).toBe(1);
		console.info(
			"JetStream default first failure to confirmed parking (ms)",
			elapsed,
		);
	} finally {
		await app.stop();
	}
}, 45000);
