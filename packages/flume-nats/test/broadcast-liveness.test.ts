import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	Flume,
	JsonCodec,
	LoggingProbe,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { RecordingProbeLogger } from "@joaofnds/flume-test-support";
import { LoggingBrokerProbe } from "../src/index";
import { durableAddressFor } from "../src/nats-address";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import {
	NatsHarness,
	RECOVERY_IDLE_HEARTBEAT_MS,
} from "./support/nats-harness";

const INSTANCE = "node-a";
const ACK_WAIT_MS = 18_000;
const HELD = ["held-1", "held-2", "held-3"];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function broadcast(): Subscription {
	return new Subscription({
		topic: new Topic(uniqueTopic()),
		name: "audit",
		delivery: DeliveryMode.Broadcast,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		startFrom: "beginning",
	});
}

describe("broadcast liveness", () => {
	it(
		"reports a stall while its connection is held past two heartbeat intervals, then delivers new events at once and the held ones after an ack wait",
		async () => {
			await using harness = await NatsHarness.start("shared", {
				idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
			});
			const sub = broadcast();
			await harness.provision({
				ackWaitMs: ACK_WAIT_MS,
				subscriptions: [{ sub, instanceId: INSTANCE }],
			});
			const { durable } = durableAddressFor(sub, harness.generation, INSTANCE);
			const proxy = await harness.proxy();
			const member = await harness.startBroker(
				{ servers: proxy.url },
				harness.probe,
				{ instanceId: INSTANCE },
			);
			const publisher = await harness.startBroker(
				{},
				new RecordingBrokerProbe(),
				{
					instanceId: INSTANCE,
				},
			);
			const handled: string[] = [];
			const consumer = await member.consume(sub, async (message) => {
				handled.push(decoder.decode(message.body));
				await message.ack();
			});
			const held = proxy.stallOn("+ACK");
			const lastDeliverySentAt = Date.now();
			await publisher.publish(sub.topic, encoder.encode("before"));
			await held;
			for (const body of HELD)
				await publisher.publish(sub.topic, encoder.encode(body));
			await waitFor(() => harness.probe.consumerStalledCalls.length > 0, {
				timeout: 5_000,
			});
			const stalledAfterMs = Date.now() - lastDeliverySentAt;
			proxy.resume();

			await publisher.publish(sub.topic, encoder.encode("after"));

			await waitFor(() => handled.includes("after"), { timeout: 2_000 });
			await waitFor(() => handled.length === 5, {
				timeout: ACK_WAIT_MS + 2_000,
			});
			expect(stalledAfterMs).toBeGreaterThanOrEqual(
				2 * RECOVERY_IDLE_HEARTBEAT_MS,
			);
			expect(harness.probe.consumerStalledCalls[0]).toMatchObject({
				durable,
				reason: "heartbeats_missed",
			});
			expect(handled.toSorted()).toEqual(
				["before", "after", ...HELD].toSorted(),
			);
			expect(consumer.lifetime.state.status).toBe("running");
			expect(harness.probe.consumerStoppedCalls).toEqual([]);
			expect(harness.probe.deliveryGaps).toEqual([]);
		},
		ACK_WAIT_MS + 15_000,
	);

	it("logs nothing at error level when a broadcast host stops as its handler returns and its broker closes", async () => {
		await using harness = await NatsHarness.start();
		const sub = broadcast();
		const topology = await harness.provision({
			subscriptions: [{ sub, instanceId: INSTANCE }],
		});
		const brokerLog = new RecordingProbeLogger();
		const hostLog = new RecordingProbeLogger();
		const broker = await harness.startBroker(
			{},
			new LoggingBrokerProbe(brokerLog),
			{ instanceId: INSTANCE },
		);
		const app = new Flume({
			namespace: "service",
			broker,
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new LoggingProbe(hostLog),
		});
		const received = Promise.withResolvers<void>();
		app.on(topology.manifest.requireSubscription(sub, INSTANCE), {
			async handle() {
				received.resolve();
			},
		});
		await app.start();
		await app.emit(sub.topic.name, "invalidate");
		await received.promise;

		await app.stop();
		await broker.close();

		expect(hostLog.linesAt("warn")).toContainEqual(
			expect.objectContaining({ event: "flume.ack_failed" }),
		);
		expect(brokerLog.linesAt("error")).toEqual([]);
		expect(hostLog.linesAt("error")).toEqual([]);
	});
});
