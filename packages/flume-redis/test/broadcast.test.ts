import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	EventHandler,
	Flume,
	JsonCodec,
	LoggingProbe,
	Probe,
	RetryPolicy,
	StartFrom,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor, waitForResult } from "@joaofnds/flume-tck";
import { FaultProxy, RecordingProbeLogger } from "@joaofnds/flume-test-support";
import { LoggingBrokerProbe } from "../src";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, fixtureManifest, REDIS_URL } from "./support/harness";

const NOOP: EventHandler = { async handle() {} };

function sub(
	topic: string,
	name: string,
	options: { delivery?: DeliveryMode; startFrom?: StartFrom } = {},
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: NOOP,
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: options.delivery ?? DeliveryMode.Competing,
		startFrom: options.startFrom,
	});
}

function broadcastSub(topic: string, name: string): Subscription {
	return sub(topic, name, { delivery: DeliveryMode.Broadcast });
}

class Deliveries {
	readonly messages: DeliveredMessage[] = [];

	deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		await msg.ack();
	};

	bodies(): string[] {
		return this.messages.map((m) => new TextDecoder().decode(m.body));
	}
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("stable broadcast delivery", () => {
	it("delivers every event to each instance's own per-instance group", async () => {
		const topic = uniqueTopic();
		const topics = [
			{
				name: topic,
				subscriptions: ["inst-a", "inst-b"].map((instanceId) => ({
					name: "cache",
					delivery: DeliveryMode.Broadcast,
					instanceId,
					maxAttempts: 3,
				})),
			},
		];
		await using a = await BrokerHarness.start({ topics, instanceId: "inst-a" });
		await using b = await BrokerHarness.start({
			manifest: a.manifest,
			registration: a.registration,
			instanceId: "inst-b",
		});
		const da = new Deliveries();
		const db = new Deliveries();
		await a.broker.consume(broadcastSub(topic, "cache"), da.deliver);
		await b.broker.consume(broadcastSub(topic, "cache"), db.deliver);

		await a.broker.publish(new Topic(topic), encode("invalidate"));

		await waitFor(() => da.messages.length === 1 && db.messages.length === 1, {
			message: "both instances should receive the broadcast event",
		});
		expect(da.bodies()).toEqual(["invalidate"]);
		expect(db.bodies()).toEqual(["invalidate"]);
		expect((await a.groupNames(topic)).sort()).toEqual(
			[
				a.group(topic, "cache", { instanceId: "inst-a" }),
				b.group(topic, "cache", { instanceId: "inst-b" }),
			].sort(),
		);
	});
});

describe("broadcast liveness", () => {
	const LONGER_THAN_THE_TEST = 60_000;

	function host(harness: BrokerHarness, probe: Probe = new FakeProbe()) {
		return new Flume({
			broker: harness.broker,
			namespace: "cache-service",
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
	}

	it("keeps a same-named broadcast subscription on another topic delivering after its namesake's host stops", async () => {
		const instanceId = uniqueTopic();
		const manifest = fixtureManifest(
			["orders", "receipts"].map((name) => ({
				name,
				subscriptions: [
					{ name: "cache", delivery: "broadcast", instanceId, maxAttempts: 3 },
				],
			})),
		);
		const [orders, receipts] = manifest.topics.map(
			(part) => part.subscriptions[0],
		);
		await using leaving = await BrokerHarness.start({
			manifest,
			broadcastMember: orders,
		});
		await using staying = await BrokerHarness.start({
			manifest,
			registration: leaving.registration,
			broadcastMember: receipts,
		});
		const stopped = host(leaving);
		const running = host(staying);
		stopped.on(orders, NOOP);
		const received = Promise.withResolvers<void>();
		running.on(receipts, {
			async handle() {
				received.resolve();
			},
		});
		try {
			await Promise.all([stopped.start(), running.start()]);

			await stopped.stop();
			await leaving.broker.close();
			await running.emit("receipts", "invalidate");
			await received.promise;

			expect(running.status().subscriptions).toMatchObject([
				{ topic: receipts.topic, state: { status: "running" } },
			]);
			expect(await staying.groupNames("receipts")).toEqual([
				staying.group("receipts", "cache", { instanceId }),
			]);
		} finally {
			await running.stop();
		}
	});

	it("logs nothing at error level when a broadcast host stops as its handler returns and its broker closes", async () => {
		const instanceId = uniqueTopic();
		const brokerLog = new RecordingProbeLogger();
		const hostLog = new RecordingProbeLogger();
		await using harness = await BrokerHarness.start(
			{
				members: [
					{ name: "cache", delivery: "broadcast", instanceId, maxAttempts: 3 },
				],
			},
			new LoggingBrokerProbe(brokerLog),
		);
		const app = host(harness, new LoggingProbe(hostLog));
		const received = Promise.withResolvers<void>();
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle() {
				received.resolve();
			},
		});
		await app.start();
		await app.emit("orders", "invalidate");
		await received.promise;

		await app.stop();
		await harness.broker.close();

		expect(hostLog.linesAt("warn")).toContainEqual(
			expect.objectContaining({ event: "flume.ack_failed" }),
		);
		expect(brokerLog.linesAt("error")).toEqual([]);
		expect(hostLog.linesAt("error")).toEqual([]);
	});

	it("reports no delivery gap once a broadcast member that held its only slot reads every entry", async () => {
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				healthCheckInterval: 25,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
						execution: { slots: 1 },
					},
				],
			},
			probe,
		);
		const app = host(harness);
		const handled: unknown[] = [];
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle(event) {
				handled.push(event.payload);
				if (event.payload !== "seen") return;
				holding.resolve();
				await release.promise;
			},
		});
		const payloads = ["seen", "kept-1", "kept-2", "kept-3", "after"];

		try {
			await app.start();
			await app.emit("orders", "seen");
			await holding.promise;
			for (const payload of payloads.slice(1))
				await app.emit("orders", payload);
			release.resolve();
			await waitFor(() => handled.length === payloads.length);
		} finally {
			await app.stop();
		}

		expect(handled).toEqual(payloads);
		expect(probe.deliveryGaps).toEqual([]);
	});

	it("reports no delivery gap while a lost read reply leaves a broadcast member's entry pending", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				redis: { url: proxy.url },
				healthCheckInterval: LONGER_THAN_THE_TEST,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
						execution: { slots: 1 },
					},
				],
			},
			probe,
		);
		const stream = harness.stream("orders");
		const [group] = await harness.groupNames("orders");
		const pending = async () =>
			(await harness.maint.xPendingRange(stream, group, "-", "+", 10)).map(
				(row) => String(row.id),
			);
		const app = host(harness);
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle(event) {
				if (event.payload !== "seen") return;
				holding.resolve();
				await release.promise;
			},
		});
		const liveRead = `STREAMS\r\n$${Buffer.byteLength(stream)}\r\n${stream}\r\n`;
		let lostId = "";

		try {
			await app.start();
			await app.emit("orders", "seen");
			await holding.promise;
			const withheld = proxy.dropRepliesAfter(liveRead);
			await app.emit("orders", "lost");
			const [, lost] = await harness.entries("orders");
			lostId = lost.id;
			release.resolve();
			await waitForResult(withheld, "the member's withheld read reply");
			await waitFor(async () => (await pending()).includes(lost.id));
		} finally {
			proxy.resume();
			await app.stop();
		}

		expect(await pending()).toContain(lostId);
		expect(probe.deliveryGaps).toEqual([]);
	});

	it("reports no delivery gap once a broadcast member recovers the entry whose read reply was lost", async () => {
		using proxy = await FaultProxy.start(REDIS_URL);
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				redis: { url: proxy.url },
				healthCheckInterval: LONGER_THAN_THE_TEST,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
						execution: { slots: 1 },
					},
				],
			},
			probe,
		);
		const stream = harness.stream("orders");
		const [group] = await harness.groupNames("orders");
		const app = host(harness);
		const handled: unknown[] = [];
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle(event) {
				handled.push(event.payload);
				if (event.payload !== "seen") return;
				holding.resolve();
				await release.promise;
			},
		});
		const liveRead = `STREAMS\r\n$${Buffer.byteLength(stream)}\r\n${stream}\r\n`;

		try {
			await app.start();
			await app.emit("orders", "seen");
			await holding.promise;
			const withheld = proxy.dropRepliesAfter(liveRead);
			await app.emit("orders", "lost");
			release.resolve();
			await waitForResult(withheld, "the member's withheld read reply");
			proxy.resume();
			await waitFor(
				async () =>
					handled.length === 2 &&
					(await harness.maint.xPending(stream, group)).pending === 0,
				{
					timeout: 15_000,
					message: "the member should recover and acknowledge the entry",
				},
			);
		} finally {
			proxy.resume();
			await app.stop();
		}

		expect(handled).toEqual(["seen", "lost"]);
		expect(probe.deliveryGaps).toEqual([]);
	});

	it("reports the entries trimmed while a broadcast member held its only slot", async () => {
		const instanceId = uniqueTopic();
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				healthCheckInterval: 25,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId,
						maxAttempts: 3,
						execution: { slots: 1 },
					},
				],
			},
			probe,
		);
		const stream = harness.stream("orders");
		const [{ name: group, "last-delivered-id": bound }] =
			await harness.maint.xInfoGroups(stream);
		const app = host(harness);
		const handled: unknown[] = [];
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle(event) {
				handled.push(event.payload);
				if (event.payload !== "seen") return;
				holding.resolve();
				await release.promise;
			},
		});
		try {
			await app.start();
			await app.emit("orders", "seen");
			await holding.promise;
			for (const payload of ["trimmed-1", "trimmed-2", "trimmed-3"])
				await app.emit("orders", payload);
			const [seen] = await harness.entries("orders");
			await harness.maint.xTrim(stream, "MAXLEN", 0);
			await app.emit("orders", "after");
			const [after] = await harness.entries("orders");

			release.resolve();
			await waitFor(
				() => probe.deliveryGaps.length > 0 && handled.length === 2,
				{ message: "the member should report the trimmed entries" },
			);

			expect(handled).toEqual(["seen", "after"]);
			expect(probe.deliveryGaps).toEqual([
				{
					stream,
					group: String(group),
					after: expect.any(String),
					through: after.id,
					missed: 3,
				},
			]);
			expect([String(bound), seen.id]).toContain(probe.deliveryGaps[0].after);
		} finally {
			await app.stop();
		}
	});

	it("reports the entries trimmed while a broadcast member was stopped once its successor reads past them", async () => {
		const probe = new RecordingBrokerProbe();
		await using first = await BrokerHarness.start(
			{
				healthCheckInterval: LONGER_THAN_THE_TEST,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
					},
				],
			},
			probe,
		);
		const member = first.manifest.topics[0].subscriptions[0];
		const stream = first.stream("orders");
		const [group] = await first.groupNames("orders");
		const handled: unknown[] = [];
		const record: EventHandler = {
			async handle(event) {
				handled.push(event.payload);
			},
		};
		const stopped = host(first);
		stopped.on(member, record);
		await stopped.start();
		await stopped.emit("orders", "seen");
		await waitFor(
			async () =>
				handled.length === 1 &&
				(await first.maint.xPending(stream, group)).pending === 0,
		);
		await stopped.stop();
		for (const payload of ["trimmed-1", "trimmed-2", "trimmed-3"])
			await first.broker.publish(member.topic, encode(payload));
		const [seen] = await first.entries("orders");
		await first.maint.xTrim(stream, "MAXLEN", 0);
		await using second = await BrokerHarness.start(
			{
				healthCheckInterval: LONGER_THAN_THE_TEST,
				manifest: first.manifest,
				registration: first.registration,
				predecessor: first,
			},
			probe,
		);
		const successor = host(second);
		successor.on(member, record);

		try {
			await successor.start();
			await successor.emit("orders", "after");
			await waitFor(() => handled.length === 2);
		} finally {
			await successor.stop();
		}

		const [after] = await second.entries("orders");

		expect(handled).toEqual(["seen", "after"]);
		expect(probe.deliveryGaps).toEqual([
			{ stream, group, after: seen.id, through: after.id, missed: 3 },
		]);
	});

	it("reports an uncounted gap when a broadcast member's group is moved past unread entries", async () => {
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				healthCheckInterval: LONGER_THAN_THE_TEST,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
						execution: { slots: 1 },
					},
				],
			},
			probe,
		);
		const stream = harness.stream("orders");
		const [{ name: group, "last-delivered-id": bound }] =
			await harness.maint.xInfoGroups(stream);
		const app = host(harness);
		const holding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle(event) {
				if (event.payload !== "seen") return;
				holding.resolve();
				await release.promise;
			},
		});

		try {
			await app.start();
			await app.emit("orders", "seen");
			await holding.promise;
			for (const payload of ["skipped-1", "skipped-2"])
				await app.emit("orders", payload);
			await harness.maint.sendCommand([
				"XGROUP",
				"SETID",
				stream,
				String(group),
				"$",
			]);
			release.resolve();
		} finally {
			await app.stop();
		}

		const [, , skipped] = await harness.entries("orders");

		expect(probe.deliveryGaps).toEqual([
			{
				stream,
				group: String(group),
				after: String(bound),
				through: skipped.id,
				missed: "unknown",
			},
		]);
	});

	it("reports an uncounted gap when a broadcast member binds on a group with no read counter", async () => {
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				healthCheckInterval: LONGER_THAN_THE_TEST,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
						execution: { slots: 1 },
					},
				],
			},
			probe,
		);
		const stream = harness.stream("orders");
		const [group] = await harness.groupNames("orders");
		const app = host(harness);
		const handled: unknown[] = [];
		app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle(event) {
				handled.push(event.payload);
			},
		});
		await app.emit("orders", "skipped");
		await app.emit("orders", "unread");
		const [skipped, unread] = await harness.entries("orders");
		await harness.maint.sendCommand([
			"XGROUP",
			"SETID",
			stream,
			group,
			skipped.id,
		]);

		try {
			await app.start();
			await waitFor(() => handled.length === 1);
		} finally {
			await app.stop();
		}

		expect(handled).toEqual(["unread"]);
		expect(probe.deliveryGaps).toEqual([
			{
				stream,
				group,
				after: skipped.id,
				through: unread.id,
				missed: "unknown",
			},
		]);
	});

	it("reports a stop and no delivery gap when a broadcast member's group is destroyed under it", async () => {
		const probe = new RecordingBrokerProbe();
		await using harness = await BrokerHarness.start(
			{
				healthCheckInterval: 25,
				members: [
					{
						name: "cache",
						delivery: "broadcast",
						instanceId: uniqueTopic(),
						maxAttempts: 3,
					},
				],
			},
			probe,
		);
		const stream = harness.stream("orders");
		const [group] = await harness.groupNames("orders");
		const app = host(harness);
		const delivered = Promise.withResolvers<void>();
		const health = app.on(harness.manifest.topics[0].subscriptions[0], {
			async handle() {
				delivered.resolve();
			},
		});

		try {
			await app.start();
			await app.emit("orders", "seen");
			await delivered.promise;
			await waitFor(
				async () => (await harness.maint.xPending(stream, group)).pending === 0,
			);
			await harness.destroyConsumerGroup("orders", group);
			await health.terminal;
		} finally {
			await app.stop();
		}
		await harness.broker.close();

		expect(probe.consumerStoppedCalls).toMatchObject([{ stream, group }]);
		expect(probe.deliveryGaps).toEqual([]);
		expect(probe.healthCheckFailures).toEqual([]);
	});

	it("logs nothing at error level when its broker closes under a running broadcast host", async () => {
		const instanceId = uniqueTopic();
		const brokerLog = new RecordingProbeLogger();
		const hostLog = new RecordingProbeLogger();
		await using harness = await BrokerHarness.start(
			{
				members: [
					{ name: "cache", delivery: "broadcast", instanceId, maxAttempts: 3 },
				],
			},
			new LoggingBrokerProbe(brokerLog),
		);
		const app = host(harness, new LoggingProbe(hostLog));
		app.on(harness.manifest.topics[0].subscriptions[0], NOOP);
		await app.start();
		await app.emit("orders", "invalidate");
		await waitFor(() =>
			hostLog.lines.some((line) => line.event === "flume.processed"),
		);

		await harness.broker.close();
		await app.stop();

		expect(brokerLog.linesAt("error")).toEqual([]);
		expect(hostLog.linesAt("error")).toEqual([]);
	});
});
