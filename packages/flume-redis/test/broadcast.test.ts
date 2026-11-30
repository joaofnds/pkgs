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
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { LoggingBrokerProbe } from "../src";
import { compareStreamIds } from "../src/stream-id";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { RecordingProbeLogger } from "../src/test-support/recording-probe-logger";
import { BrokerHarness, fixtureManifest } from "./support/harness";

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
			const trimmed = (await harness.entries("orders")).slice(1);
			await harness.maint.xTrim(harness.stream("orders"), "MAXLEN", 0);
			await app.emit("orders", "after");

			release.resolve();
			await waitFor(() => probe.deliveryGaps.length > 0, {
				message: "the member should report the trimmed entries",
			});

			const [gap] = probe.deliveryGaps;
			expect(handled).toEqual(["seen", "after"]);
			expect(probe.deliveryGaps).toEqual([
				{
					stream: harness.stream("orders"),
					group: (await harness.groupNames("orders"))[0],
					after: gap.after,
					through: gap.through,
					missed: 3,
				},
			]);
			expect(compareStreamIds(gap.after, trimmed[0].id)).toBeLessThan(0);
			expect(compareStreamIds(gap.through, trimmed[2].id)).toBeGreaterThan(0);
		} finally {
			await app.stop();
		}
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
