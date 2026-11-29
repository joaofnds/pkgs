import { expect, it } from "bun:test";
import {
	DeliveryAdmission,
	Flume,
	JsonCodec,
	type ManifestSubscription,
	SystemClock,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RedisStreamsBroker } from "../src";
import { parkingFenceKey } from "../src/redis-parking-keys";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";
import {
	consumerStartingElsewhere,
	observedSlot,
	parkingOccupants,
	slotsHolding,
} from "./support/parking-slot";

async function pair() {
	const cleanup = new AsyncDisposableStack();
	try {
		const proxy = cleanup.use(await FaultProxy.start(REDIS_URL));
		const brokerProbe = new RecordingBrokerProbe();
		const h = cleanup.use(
			await BrokerHarness.start(
				{
					redis: { url: proxy.url },
					members: [{ name: "ship", execution: { slots: 2 } }],
				},
				brokerProbe,
			),
		);
		const member = h.manifest.topics[0].subscriptions[0];
		const probe = new FakeProbe(),
			release = Promise.withResolvers<void>();
		const app = new Flume({
			broker: h.broker,
			namespace: "worker",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
		const entered: string[] = [];
		app.on(member, {
			async handle(e) {
				entered.push(String(e.payload));
				await release.promise;
			},
		});
		await app.start();
		cleanup.defer(async () => {
			release.resolve();
			proxy.resume();
			await app.stop();
		});
		await app.emit(member.topic.name, "first");
		await app.emit(member.topic.name, "second");
		await waitFor(() => entered.length === 2);
		const stream = h.stream(member.topic),
			group = h.addresses.group(member, ""),
			state = h.addresses.parkingState(member.parking);
		const original = await h.maint.xPendingRange(stream, group, "-", "+", 2);
		expect(original).toHaveLength(2);
		const [first, second] = original.map((row) => String(row.id));
		const a = await observedSlot(h, state, `live:${first}`);
		return {
			proxy,
			h,
			app,
			probe,
			brokerProbe,
			release,
			stream,
			group,
			state,
			first,
			second,
			slot: a.slot,
			firstKey: a.key,
			topic: member.topic.name,
			[Symbol.asyncDispose]: () => cleanup.disposeAsync(),
		};
	} catch (error) {
		await cleanup.disposeAsync();
		throw error;
	}
}

function worker(
	broker: RedisStreamsBroker,
	member: ManifestSubscription,
	handle: (payload: unknown) => Promise<void>,
) {
	const app = new Flume({
		broker,
		namespace: "worker",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe: new FakeProbe(),
	});
	app.on(member, { handle: (e) => handle(e.payload) });
	return app;
}

async function readOnceMore(proxy: FaultProxy, key: string) {
	const read = proxy.stallOn(
		`$5\r\nHMGET\r\n$${Buffer.byteLength(key)}\r\n${key}\r\n`,
	);
	await waitForResult(read, "another read of the damaged parking record");
	proxy.resume();
}

it("reports a zero native XACK only for the independently acknowledged position", async () => {
	await using f = await pair();
	const held = f.proxy.stallOn("$4\r\nXACK\r\n");
	f.release.resolve();
	await waitForResult(held, "native XACK");
	expect(await f.h.maint.xAck(f.stream, f.group, f.first)).toBe(1);
	f.proxy.resume();
	await waitFor(
		() => f.probe.ackFailedCalls.length + f.probe.processedCalls.length === 2,
	);
	expect(f.probe.ackFailedCalls.map((x) => x.msg.id)).toEqual([f.first]);
	expect(f.probe.processedCalls.map((x) => x.msg.id)).toEqual([f.second]);
	expect(
		await f.h.maint.xPendingRange(f.stream, f.group, "-", "+", 2),
	).toHaveLength(0);
});

it("keeps a malformed source pending while acknowledging and freeing its healthy neighbor", async () => {
	await using f = await pair();
	await f.h.maint.hSet(f.firstKey, "m", "malformed");

	f.release.resolve();
	await waitFor(
		() => f.probe.ackFailedCalls.length + f.probe.processedCalls.length === 2,
	);

	expect(f.probe.ackFailedCalls.map((x) => x.msg.id)).toEqual([f.first]);
	expect(f.probe.processedCalls.map((x) => x.msg.id)).toEqual([f.second]);
	expect(
		(await f.h.maint.xPendingRange(f.stream, f.group, "-", "+", 2)).map((row) =>
			String(row.id),
		),
	).toEqual([f.first]);
	expect(String(await f.h.maint.hGet(f.firstKey, "m"))).toBe("malformed");
	expect(await parkingOccupants(f.h, f.state)).not.toContain(
		`live:${f.second}`,
	);
});

it("keeps delivering fresh entries and reports a malformed slot once while it stays damaged", async () => {
	await using f = await pair();
	await f.h.maint.hSet(f.firstKey, "m", "malformed");
	f.release.resolve();
	await waitFor(() => f.brokerProbe.healthCheckFailures.length > 0);
	await readOnceMore(f.proxy, f.firstKey);
	await readOnceMore(f.proxy, f.firstKey);

	await f.app.emit(f.topic, "third");
	await f.app.emit(f.topic, "fourth");
	await waitFor(() => f.probe.processedCalls.length === 3);

	expect(f.brokerProbe.healthCheckFailures).toEqual([
		{
			name: "ConsumerBindingError",
			message: "consumer binding failed: refused",
		},
	]);
	expect(f.brokerProbe.consumerStoppedCalls).toEqual([]);
	expect(String(await f.h.maint.hGet(f.firstKey, "m"))).toBe("malformed");
});

it("keeps a transferred source pending when its fence expires in flight and settles the independent peer", async () => {
	await using f = await pair();
	const held = f.proxy.stallOn("$4\r\nXACK\r\n");
	f.release.resolve();
	await waitForResult(held, "native XACK");
	const fence = parkingFenceKey(f.state, f.slot);
	await f.h.maint.pExpire(fence, 20);
	await waitFor(async () => (await f.h.maint.exists(fence)) === 0);
	await f.h.maint.xClaim(f.stream, f.group, "successor", 0, f.first);
	f.proxy.resume();
	await waitFor(
		() => f.probe.ackFailedCalls.length + f.probe.processedCalls.length === 2,
	);
	expect(f.probe.ackFailedCalls.map((x) => x.msg.id)).toEqual([f.first]);
	expect(f.probe.processedCalls.map((x) => x.msg.id)).toEqual([f.second]);
	expect(
		(await f.h.maint.xPendingRange(f.stream, f.group, "-", "+", 2)).map(
			(row) => [String(row.id), String(row.consumer)],
		),
	).toEqual([[f.first, "successor"]]);
});

it("reports no positive reply when a shared physical ACK socket disappears before Redis executes", async () => {
	await using f = await pair();
	const held = f.proxy.stallOn("$4\r\nXACK\r\n");
	f.release.resolve();
	await waitForResult(held, "native XACK");
	f.proxy.sever();
	f.proxy.resume();
	await waitFor(() => f.probe.ackFailedCalls.length === 2);
	expect(f.probe.processedCalls).toHaveLength(0);
	expect(
		(await f.h.maint.xPendingRange(f.stream, f.group, "-", "+", 2)).map((row) =>
			String(row.id),
		),
	).toEqual([f.first, f.second]);
});

it("refuses the acknowledgement and preserves its slot when the slot is reassigned in flight", async () => {
	await using f = await pair();
	const held = f.proxy.stallOn("$4\r\nXACK\r\n");
	f.release.resolve();
	await waitForResult(held, "native XACK");
	const successor = "live:1-0",
		field = `s:${f.slot}`;

	await f.h.maint
		.multi()
		.hSet(f.firstKey, "op", successor)
		.hSet(f.state, field, successor)
		.set(parkingFenceKey(f.state, f.slot), "successor-token")
		.exec();
	f.proxy.resume();
	await waitFor(
		() => f.probe.ackFailedCalls.length + f.probe.processedCalls.length === 2,
	);

	expect(f.probe.ackFailedCalls.map((x) => x.msg.id)).toEqual([f.first]);
	expect(f.probe.processedCalls.map((x) => x.msg.id)).toEqual([f.second]);
	expect(
		(await f.h.maint.xPendingRange(f.stream, f.group, "-", "+", 2)).map((row) =>
			String(row.id),
		),
	).toEqual([f.first]);
	expect(String(await f.h.maint.hGet(f.state, field))).toBe(successor);
	expect(String(await f.h.maint.hGet(f.firstKey, "op"))).toBe(successor);
});

it("reports no damage for a slot retired while the intake audit reads its record", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	const brokerProbe = new RecordingBrokerProbe();
	await using h = await BrokerHarness.start(
		{
			redis: { url: proxy.url },
			members: [{ name: "ship", execution: { slots: 2 } }],
		},
		brokerProbe,
	);
	const member = h.manifest.topics[0].subscriptions[0],
		state = h.addresses.parkingState(member.parking),
		probe = new FakeProbe(),
		release = Promise.withResolvers<void>();
	const app = new Flume({
		broker: h.broker,
		namespace: "worker",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	const entered: string[] = [];
	app.on(member, {
		async handle(e) {
			entered.push(String(e.payload));
			if (e.payload === "held") await release.promise;
		},
	});
	await app.start();
	try {
		await app.emit(member.topic.name, "held");
		await waitFor(() => entered.length === 1);
		const [source] = await h.maint.xPendingRange(
			h.stream(member.topic),
			h.addresses.group(member, ""),
			"-",
			"+",
			1,
		);
		const { slot, key } = await observedSlot(h, state, `live:${source.id}`);
		const audit = proxy.stallOn(
			`$5\r\nHMGET\r\n$${Buffer.byteLength(key)}\r\n${key}\r\n`,
		);
		await waitForResult(audit, "intake audit of the occupied slot");

		await h.maint
			.multi()
			.hDel(state, `s:${slot}`)
			.hDel(key, ["op", "m", "v", "b", "c", "o"])
			.exec();
		proxy.resume();
		await app.emit(member.topic.name, "fresh");
		await waitFor(() => probe.processedCalls.length === 1);

		expect(brokerProbe.healthCheckFailures).toEqual([]);
	} finally {
		release.resolve();
		proxy.resume();
		await app.stop();
	}
});

it("withholds an expired native admission without losing the other position in the read batch", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		consumerName: "first-worker",
		reclaim: { interval: 5000, minIdleTime: 30000, staggerMs: 0 },
		members: [{ name: "ship", execution: { slots: 2 } }],
	});
	const m = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(m.topic),
		group = h.addresses.group(m, "");
	const handled: string[] = [],
		probe = new FakeProbe();
	const app = new Flume({
		broker: h.broker,
		namespace: "worker",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	app.on(m, {
		async handle(e) {
			handled.push(String(e.payload));
		},
	});
	await app.emit(m.topic.name, "expiring");
	await app.emit(m.topic.name, "healthy");
	const clock = proxy.stallOn("$4\r\nTIME\r\n");
	await app.start();
	try {
		await waitForResult(clock, "native grant clock");
		const rows = await h.maint.xPendingRange(stream, group, "-", "+", 2);
		expect(rows).toHaveLength(2);
		const id = String(rows[0].id);
		await h.maint.sendCommand([
			"XCLAIM",
			stream,
			group,
			"first-worker",
			"0",
			id,
			"IDLE",
			"29800",
			"RETRYCOUNT",
			"1",
			"JUSTID",
		]);
		proxy.resume();
		const grant = proxy.stallOn("before-handler");
		await waitForResult(grant, "durable grant before handler");
		await waitFor(
			async () =>
				Number(
					(await h.maint.xPendingRange(stream, group, id, id, 1))[0]
						.millisecondsSinceLastDelivery,
				) >= 30000,
		);
		await h.maint.xClaim(stream, group, "successor", 0, id);
		proxy.resume();
		await waitFor(() => probe.processedCalls.length === 1);
		expect(handled).toEqual(["healthy"]);
		expect(
			(await h.maint.xPendingRange(stream, group, "-", "+", 2)).map((row) => [
				String(row.id),
				String(row.consumer),
			]),
		).toEqual([[id, "successor"]]);
	} finally {
		proxy.resume();
		await app.stop();
	}
});

it("withholds the actual handler when synchronous decoding consumes the remaining native lease", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using h = await BrokerHarness.start({
		redis: { url: proxy.url },
		consumerName: "decoding-worker",
		reclaim: { interval: 5000, minIdleTime: 30000, staggerMs: 0 },
		members: [{ name: "ship", execution: { slots: 1 } }],
	});
	const member = h.manifest.topics[0].subscriptions[0],
		stream = h.stream(member.topic),
		group = h.addresses.group(member, "");
	const probe = new FakeProbe(),
		codec = new JsonCodec();
	let decoded = 0,
		invoked = 0;
	const app = new Flume({
		broker: h.broker,
		namespace: "worker",
		clock: new SystemClock(),
		probe,
		codec: {
			encodeInto: (value, destination) => codec.encodeInto(value, destination),
			decode: (bytes) => {
				decoded++;
				Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 350);
				return codec.decode(bytes);
			},
		},
	});
	app.on(member, {
		async handle() {
			invoked++;
		},
	});
	await app.emit(member.topic.name, "decoding");
	const observed = proxy.stallOn("$4\r\nTIME\r\n");
	await app.start();
	try {
		await waitForResult(observed, "native lease sample");
		const [source] = await h.maint.xPendingRange(stream, group, "-", "+", 1);
		expect(source).toBeDefined();
		await h.maint.sendCommand([
			"XCLAIM",
			stream,
			group,
			"decoding-worker",
			"0",
			String(source.id),
			"IDLE",
			"29750",
			"RETRYCOUNT",
			"1",
			"JUSTID",
		]);
		proxy.resume();
		await waitFor(() => probe.failedCalls.length > 0 || invoked > 0);
		expect(decoded).toBe(1);
		expect(invoked).toBe(0);
		const [retained] = await h.maint.xPendingRange(
			stream,
			group,
			source.id,
			source.id,
			1,
		);
		expect(String(retained.consumer)).toBe("decoding-worker");
		expect(probe.processedCalls).toHaveLength(0);
	} finally {
		proxy.resume();
		await app.stop();
	}
});

it("keeps one parking slot for a source two consumers reserve from different start slots", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	const brokerProbe = new RecordingBrokerProbe(),
		reclaim = { interval: 250, minIdleTime: 30000, staggerMs: 0 };
	await using h = await BrokerHarness.start(
		{
			redis: { url: proxy.url },
			consumerName: "first",
			admission: new DeliveryAdmission(),
			reclaim,
			members: [{ name: "ship", execution: { slots: 1 } }],
		},
		brokerProbe,
	);
	const member = h.manifest.topics[0].subscriptions[0],
		state = h.addresses.parkingState(member.parking),
		group = h.addresses.group(member, "");
	const release = Promise.withResolvers<void>(),
		entered: unknown[] = [];
	await using cleanup = new AsyncDisposableStack();
	const first = worker(h.broker, member, async () => {});
	await first.start();
	cleanup.defer(() => first.stop());
	const reserving = proxy.stallOn("before-handler");
	await first.emit(member.topic.name, "contested");
	await waitForResult(reserving, "the first consumer's reservation");
	const [source] = await h.maint.xPendingRange(
		h.stream(member.topic),
		group,
		"-",
		"+",
		1,
	);
	const operation = `live:${String(source.id)}`;
	await h.makePendingEligible(member.topic.name, group);
	const peer = new RedisStreamsBroker({
		manifest: h.manifest,
		registration: h.registration,
		redis: { url: REDIS_URL },
		consumerName: consumerStartingElsewhere({
			consumer: "first",
			operation,
			limit: member.parkingRetry.maxPending,
		}),
		admission: new DeliveryAdmission(),
		reclaim,
	});
	await peer.connect();
	cleanup.defer(() => peer.close());
	const second = worker(peer, member, async (payload) => {
		entered.push(payload);
		await release.promise;
	});
	await second.start();
	cleanup.defer(() => second.stop());
	cleanup.defer(() => {
		release.resolve();
		proxy.resume();
	});
	await waitFor(() => entered.length === 1);

	proxy.resume();
	await waitFor(() => brokerProbe.deliveryIssues.length === 1);

	expect(await slotsHolding(h, state, operation)).toHaveLength(1);
});
