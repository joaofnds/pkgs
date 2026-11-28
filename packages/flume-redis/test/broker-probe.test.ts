import { beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DeliveredMessage,
	DeliveryMode,
	EventHandler,
	Flume,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	StartFrom,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { BrokerClosedError } from "../src/broker-closed-error";
import { ConsumerStall } from "../src/consumer-stall";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "../src/test-support/throwing-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";

const NOOP_HANDLER: EventHandler = { async handle() {} };
const NAMESPACE = "svc";

function subscription(
	topic: string,
	name: string,
	options: { delivery?: DeliveryMode; startFrom?: StartFrom } = {},
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: NOOP_HANDLER,
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: options.delivery ?? DeliveryMode.Competing,
		startFrom: options.startFrom,
	});
}

class Deliveries {
	readonly messages: DeliveredMessage[] = [];
	mode: "ack" | "nack" = "ack";

	deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		if (this.mode === "ack") await msg.ack();
		else await msg.nack();
	};
}

class StallTimeline extends RecordingBrokerProbe {
	readonly stalledAt: number[] = [];

	consumerStalled(stall: ConsumerStall): void {
		super.consumerStalled(stall);
		this.stalledAt.push(Date.now());
	}
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

const gapBefore = (times: number[], nth: number): number =>
	times[nth - 1] - times[nth - 2];

async function interruptReads(
	harness: BrokerHarness,
	client: string,
	count: number,
): Promise<void> {
	for (let turn = 0; turn < count; turn++) {
		await waitFor(async () => {
			const [id] = await harness.idsByLastCommand(client, "xreadgroup");
			if (!id) return false;
			return (
				Number(
					await harness.maint.sendCommand(["CLIENT", "UNBLOCK", id, "ERROR"]),
				) === 1
			);
		});
	}
}

describe("BrokerProbe wiring", () => {
	let probe: RecordingBrokerProbe;

	beforeEach(() => {
		probe = new RecordingBrokerProbe();
	}, 30_000);

	async function start(
		overrides: Parameters<typeof BrokerHarness.start>[0] = {},
	): Promise<BrokerHarness> {
		return BrokerHarness.start(overrides, probe);
	}

	it("reports connected once the broker connects", async () => {
		await using _harness = await start();

		expect(probe.connectedCount).toBe(1);
	});

	it("reports the number of messages reclaimed in a pass", async () => {
		await using harness = await start({
			reclaim: {
				interval: 50,
				minIdleTime: 50,
				throughputThreshold: 1_000_000,
			},
		});
		const topic = uniqueTopic();
		const deliveries = new Deliveries();
		deliveries.mode = "nack";
		await harness.broker.consume(subscription(topic, "h"), deliveries.deliver);

		const backlog = 6;
		for (let i = 0; i < backlog; i++) {
			await harness.broker.publish(new Topic(topic), encode(`m${i}`));
		}

		await waitFor(
			() => probe.reclaimedCounts.reduce((sum, n) => sum + n, 0) >= backlog,
			{ message: "the probe should observe the reclaimed backlog" },
		);
		expect(probe.reclaimedCounts.every((n) => n > 0)).toBe(true);
	});

	it("reports no reclaim for a consumer with nothing pending", async () => {
		await using harness = await start();
		const topic = uniqueTopic();
		const deliveries = new Deliveries();
		await harness.broker.consume(subscription(topic, "h"), deliveries.deliver);

		await harness.broker.publish(new Topic(topic), encode("acked"));
		await waitFor(() => deliveries.messages.length === 1);
		await sleep(300);

		expect(probe.reclaimedCounts).toEqual([]);
	});

	it("isolates a consumer denied permission to reclaim pending deliveries", async () => {
		await using admin = await BrokerHarness.start();
		const user = uniqueTopic();
		await admin.maint.sendCommand([
			"ACL",
			"SETUSER",
			user,
			"on",
			">pw",
			"~*",
			"+@all",
			"-xautoclaim",
		]);
		try {
			await using broker = await BrokerHarness.start(
				{ redis: { url: REDIS_URL, username: user, password: "pw" } },
				probe,
			);
			const deliveries = new Deliveries();
			const handle = await broker.broker.consume(
				subscription(uniqueTopic(), "h"),
				deliveries.deliver,
			);
			expect(await handle.lifetime.terminal).toMatchObject({
				status: "terminal",
				reason: "refused",
				scope: "subscription",
			});
			expect(probe.consumerStoppedCalls[0].error.message).toStartWith("NOPERM");
			expect(deliveries.messages).toHaveLength(0);
		} finally {
			await admin.maint.sendCommand(["ACL", "DELUSER", user]);
		}
	});

	it("paces a read that keeps failing and reports it as a consumer stall", async () => {
		const timeline = new StallTimeline();
		const name = uniqueTopic();
		await using harness = await BrokerHarness.start(
			{ redis: { url: REDIS_URL, name }, readTimeout: 2000 },
			timeline,
		);
		const handle = await harness.broker.consume(
			subscription(uniqueTopic(), "h"),
			new Deliveries().deliver,
		);

		await interruptReads(harness, name, 5);
		await waitFor(() => timeline.stalledAt.length === 4);
		expect(handle.lifetime.state.status).toBe("stalled");
		expect(timeline.consumerStalledCalls[0].consecutive).toBe(2);
		expect(timeline.consumerStalledCalls[0].error.message).toStartWith(
			"UNBLOCKED",
		);
		expect(gapBefore(timeline.stalledAt, 4)).toBeGreaterThanOrEqual(
			gapBefore(timeline.stalledAt, 2) + 300,
		);
	});

	it("restarts the stall count once a read succeeds again", async () => {
		const timeline = new StallTimeline();
		const name = uniqueTopic();
		await using harness = await BrokerHarness.start(
			{ redis: { url: REDIS_URL, name }, readTimeout: 2000 },
			timeline,
		);
		const topic = uniqueTopic();
		const deliveries = new Deliveries();
		const handle = await harness.broker.consume(
			subscription(topic, "h"),
			deliveries.deliver,
		);
		await interruptReads(harness, name, 2);
		await waitFor(() => timeline.consumerStalledCalls.length === 1);
		await harness.broker.publish(new Topic(topic), encode("restored"));
		await waitFor(
			() =>
				deliveries.messages.length === 1 &&
				handle.lifetime.state.status === "running",
		);

		await interruptReads(harness, name, 2);
		await waitFor(() => timeline.consumerStalledCalls.length === 2);
		expect(timeline.consumerStalledCalls[1].consecutive).toBe(2);
	});

	it("reports neither a reclaim failure nor a stop for a consumer that was stopped", async () => {
		await using harness = await start();
		const topic = uniqueTopic();
		const running = await harness.broker.consume(
			subscription(topic, "h"),
			new Deliveries().deliver,
		);

		await running.stop();
		await sleep(300);

		expect(probe.reclaimFailures).toEqual([]);
		expect(probe.consumerStoppedCalls).toEqual([]);
	});

	it("reports a stop when a consumer's read client closes itself", async () => {
		await using harness = await start({
			redis: {
				url: REDIS_URL,
				name: "flume-reader",
				socket: { reconnectStrategy: false },
			},
		});
		const topic = uniqueTopic();
		await harness.broker.consume(
			subscription(topic, "h"),
			new Deliveries().deliver,
		);

		let readers: string[] = [];
		await waitFor(
			async () => {
				readers = await harness.idsByLastCommand("flume-reader", "xreadgroup");
				return readers.length === 1;
			},
			{ message: "the read client should block in XREADGROUP" },
		);

		await harness.killClients(readers);

		await waitFor(() => probe.consumerStoppedCalls.length === 1, {
			message: "a read client that closed itself should surface as a stop",
		});
		expect(probe.consumerStoppedCalls[0].stream).toBe(harness.stream(topic));
		expect(probe.consumerStoppedCalls[0].group).toBe(harness.group(topic, "h"));
	});

	it("reports no stop for a consumer the broker closed", async () => {
		const harness = await start();
		await harness.broker.consume(
			subscription(uniqueTopic(), "h"),
			new Deliveries().deliver,
		);

		await harness.stop();
		await sleep(300);

		expect(probe.consumerStoppedCalls).toEqual([]);
	});

	it("reports no connection abandoned for a broker the caller closed", async () => {
		const harness = await start();

		await harness.stop();
		await sleep(300);

		expect(probe.connectionAbandonedCalls).toEqual([]);
	});

	it("reports a write client that gave up reconnecting", async () => {
		await using harness = await start({
			redis: {
				url: REDIS_URL,
				name: "flume-writer",
				socket: { reconnectStrategy: false },
			},
		});

		expect(await harness.killNamedClients("flume-writer")).toBe(1);

		await waitFor(() => probe.connectionAbandonedCalls.length === 1, {
			message: "a write client that gave up should surface as abandoned",
		});

		expect(probe.disconnectedCount).toBe(0);
		await expect(
			harness.broker.publish(new Topic(uniqueTopic()), encode("after")),
		).rejects.toBeInstanceOf(BrokerClosedError);
	});

	it("keeps both clients open on an idle server under a socket timeout", async () => {
		const readTimeout = 500;
		await using harness = await start({
			redis: {
				url: REDIS_URL,
				name: "flume-idle",
				socket: { socketTimeout: 2 * readTimeout },
			},
			readTimeout,
		});
		await harness.broker.consume(
			subscription(uniqueTopic(), "h"),
			new Deliveries().deliver,
		);

		await sleep(4 * readTimeout);

		expect(await harness.clientIds("flume-idle")).toHaveLength(2);
		expect(probe.connectionAbandonedCalls).toEqual([]);
		expect(probe.consumerStoppedCalls).toEqual([]);
	});

	it("keeps a consumer's read client open while its handler outlasts the socket timeout", async () => {
		const readTimeout = 500;
		const socketTimeout = 2 * readTimeout;
		await using harness = await start({
			redis: { url: REDIS_URL, socket: { socketTimeout } },
			readTimeout,
		});
		const topic = uniqueTopic();
		const deliveries = new Deliveries();
		const handlerDelays = [2.5 * socketTimeout];
		await harness.broker.consume(subscription(topic, "h"), async (msg) => {
			await sleep(handlerDelays.shift() ?? 0);
			await deliveries.deliver(msg);
		});

		await harness.broker.publish(new Topic(topic), encode("slow"));
		await waitFor(() => deliveries.messages.length === 1, {
			timeout: 4 * socketTimeout,
			message: "the slow handler should finish",
		});
		await harness.broker.publish(new Topic(topic), encode("next"));

		await waitFor(() => deliveries.messages.length === 2, {
			message: "the read client should still deliver after the slow handler",
		});
		expect(probe.consumerStoppedCalls).toEqual([]);
	});

	it("survives a killed connection and resumes delivering", async () => {
		await using harness = await start({
			redis: { url: REDIS_URL, name: "flume-victim" },
		});
		const topic = uniqueTopic();
		const deliveries = new Deliveries();
		await harness.broker.consume(subscription(topic, "h"), deliveries.deliver);
		await harness.broker.publish(new Topic(topic), encode("before"));
		await waitFor(() => deliveries.messages.length === 1);

		expect(await harness.killNamedClients("flume-victim")).toBeGreaterThan(0);

		await waitFor(
			() => probe.disconnectedCount >= 1 && probe.reconnectedCount >= 1,
			{
				message: "a killed write client should reconnect through the lifecycle",
			},
		);
		await harness.broker.publish(new Topic(topic), encode("after"));
		await waitFor(() => deliveries.messages.length === 2, {
			message: "delivery should resume once the clients are back",
		});
	});

	it("reports the groups destroyed by the reaper", async () => {
		await using harness = await start({
			broadcast: { heartbeatInterval: 25, heartbeatTtl: 100 },
			reaper: { interval: 40, trim: false },
		});
		const topic = uniqueTopic();
		await harness.broker.consume(
			subscription(topic, "cache", { delivery: DeliveryMode.Broadcast }),
			new Deliveries().deliver,
		);
		await harness.seedOrphanBroadcastGroup(
			topic,
			harness.group(topic, "cache", { instanceId: "dead-inst" }),
		);

		await waitFor(() => probe.reapedCalls.length > 0, {
			message: "the probe should observe the reaper destroying the orphan",
		});
		expect(probe.reapedCalls[0].groupsDestroyed).toBeGreaterThanOrEqual(1);
		expect(probe.reapedCalls[0].streamsTrimmed).toBe(0);
	});

	it("reports a reaper failure instead of dropping it", async () => {
		await using harness = await start({
			reaper: { interval: 40, trim: false },
		});
		const topic = uniqueTopic();
		await harness.broker.consume(
			subscription(topic, "h"),
			new Deliveries().deliver,
		);

		await harness.corruptBroadcastRegistry(topic);

		await waitFor(() => probe.reapFailures.length > 0, {
			message:
				"a reaper hitting a corrupt registry key should surface via the probe",
		});
	});

	it("keeps delivering messages when the broker probe throws", async () => {
		await using hostile = await BrokerHarness.start(
			{
				reclaim: {
					interval: 50,
					minIdleTime: 50,
					throughputThreshold: 1_000_000,
				},
			},
			new ThrowingBrokerProbe(),
		);
		const topic = uniqueTopic();
		const deliveries = new Deliveries();
		await hostile.broker.consume(subscription(topic, "h"), deliveries.deliver);

		await hostile.broker.publish(new Topic(topic), encode("hi"));

		await waitFor(() => deliveries.messages.length === 1, {
			message: "a throwing broker probe must not break delivery",
		});
	});

	it("stops a consumer's read loop without busy-spinning when its group is destroyed", async () => {
		await using harness = await start();
		const topic = uniqueTopic();
		const group = harness.group(topic, "h");
		await harness.broker.consume(
			subscription(topic, "h"),
			new Deliveries().deliver,
		);

		await harness.destroyConsumerGroup(topic, group);

		await waitFor(() => probe.consumerStoppedCalls.length >= 1, {
			message:
				"destroying a live consumer's group should surface via the probe",
		});

		const surfaced = probe.consumerStoppedCalls[0];
		expect(surfaced.stream).toBe(harness.stream(topic));
		expect(surfaced.group).toBe(group);
		expect(surfaced.error.message).toStartWith("NOGROUP");

		const observed = probe.consumerStoppedCalls.length;
		await new Promise((resolve) => setTimeout(resolve, 500));
		expect(probe.consumerStoppedCalls.length).toBe(observed);
	});

	it("reports the result of a dead-letter redrive", async () => {
		await using harness = await start();
		const topic = uniqueTopic();
		const handler = new RecordingHandler();
		handler.shouldFail = true;
		const flume = new Flume({
			namespace: NAMESPACE,
			broker: harness.broker,
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		flume.on(topic, "flaky", handler, {
			retry: new RetryPolicy({ maxAttempts: 1 }),
		});
		await flume.start();

		await flume.emit(topic, new JsonRecord([["n", 1]]));
		const parking = new Topic(topic, {
			namespace: NAMESPACE,
			subscription: "flaky",
			delivery: DeliveryMode.Competing,
		});
		await waitFor(async () => (await harness.streamLength(parking)) > 0);

		handler.shouldFail = false;
		await harness.broker.redriveDeadLetters(parking);

		expect(probe.redroveResults).toEqual([{ redriven: 1, skipped: 0 }]);
	});
});
