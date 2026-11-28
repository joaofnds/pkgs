import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { BrokerProbe, NatsStreamsBroker } from "../src/index";
import { competingAddress } from "../src/test-support/addresses";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { ThrowingBrokerProbe } from "../src/test-support/throwing-broker-probe";
import { NATS_URL } from "./support/endpoint";
import { RegisteredFixture } from "./support/registered-topology";

function subscription(topic: string, name: string): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe("BrokerProbe wiring", () => {
	const open: NatsStreamsBroker[] = [];
	let probe: RecordingBrokerProbe;
	let admin: NatsConnection;
	let jsm: JetStreamManager;

	beforeEach(async () => {
		probe = new RecordingBrokerProbe();
		admin = await connect({ servers: NATS_URL });
		jsm = await jetstreamManager(admin);
	}, 30_000);

	afterEach(async () => {
		await Promise.all(open.splice(0).map((broker) => broker.close()));
		await admin.close();
	}, 30_000);

	async function start(
		sub?: Subscription,
		brokerProbe: BrokerProbe = probe,
	): Promise<NatsStreamsBroker> {
		const broker = new NatsStreamsBroker(
			{
				nats: { servers: NATS_URL },
				ackWait: 30000,
				topology:
					sub &&
					(await RegisteredFixture.provision(jsm, { subscriptions: [sub] })),
			},
			brokerProbe,
		);
		await broker.connect();
		open.push(broker);
		return broker;
	}

	it("reports connected once the broker connects", async () => {
		await start();

		expect(probe.connectedCount).toBe(1);
	});

	it("reports a delivery failure instead of dropping it", async () => {
		const topic = uniqueTopic();
		const sub = subscription(topic, "h");
		const broker = await start(sub);
		await broker.consume(sub, async () => {
			throw new Error("deliver boom");
		});

		await broker.publish(new Topic(topic), encode("hi"));

		await waitFor(() => probe.deliveryFailures.length > 0, {
			message: "a failing delivery should surface via the probe",
		});
	});

	it("detaches an arbitrary delivery thrown by a raw callback from its probe", async () => {
		const sub = subscription(uniqueTopic(), "throwing");
		const broker = await start(sub);
		await broker.consume(sub, async (msg) => {
			throw msg;
		});
		await broker.publish(sub.topic, Uint8Array.of(1));

		await waitFor(() => probe.deliveryFailures.length > 0);

		const observation = probe.deliveryFailures[0];
		const { subject, durable } = competingAddress(sub);
		expect(observation).toEqual({
			name: "ThrownValue",
			message: "Non-Error object thrown",
			subject,
			durable,
			stage: "delivery",
			position: "1",
			dispatchEntered: true,
		});
		expect(Object.isFrozen(observation)).toBe(true);
		const info = await jsm.consumers.info(
			competingAddress(sub).stream.name,
			competingAddress(sub).durable,
		);
		expect(info.num_ack_pending).toBe(1);
	});

	it("reports a terminal stop without a subsequent stall when the durable disappears", async () => {
		const sub = subscription(uniqueTopic(), "h");
		const broker = await start(sub);
		// the instanceId is unused for a competing subscription
		const durable = competingAddress(sub).durable;
		await broker.consume(sub, async () => {});
		// a delete that beats the first pull surfaces only as heartbeats_missed, about 30 s later
		await waitFor(
			async () =>
				(await jsm.consumers.info(competingAddress(sub).stream.name, durable))
					.num_waiting > 0,
		);

		await jsm.consumers.delete(competingAddress(sub).stream.name, durable);

		await waitFor(() => probe.consumerStoppedCalls.length > 0);
		expect(probe.consumerStalledCalls).toEqual([]);
	});

	it("reports neither a stall nor a degradation on an intentional stop", async () => {
		const topic = uniqueTopic();
		const sub = subscription(topic, "h");
		const broker = await start(sub);
		const received: DeliveredMessage[] = [];
		const consumer = await broker.consume(sub, async (msg) => {
			received.push(msg);
			await msg.ack();
		});
		await broker.publish(new Topic(topic), encode("hi"));
		// prove the consumer and its status watcher were live, so the absence
		// asserted below is not vacuous
		await waitFor(() => received.length === 1, {
			message: "the consumer should be delivering before it is stopped",
		});

		await consumer.stop();
		await broker.close();

		// messages.stop() defers each status listener's stop through _push, so a
		// synchronous assertion here would pass even against a regression
		await sleep(500);
		expect(probe.consumerStalledCalls).toEqual([]);
		expect(probe.consumerDegradedCalls).toEqual([]);
	});

	it("reports no consumer stop when a consumer is stopped on a live connection", async () => {
		const topic = uniqueTopic();
		const sub = subscription(topic, "h");
		const broker = await start(sub);
		const received: DeliveredMessage[] = [];
		const consumer = await broker.consume(sub, async (msg) => {
			received.push(msg);
			await msg.ack();
		});
		await broker.publish(new Topic(topic), encode("hi"));
		await waitFor(() => received.length === 1, {
			message: "the consumer should be delivering before it is stopped",
		});

		await consumer.stop();

		// the drain reports from a callback after its iterator ends, so a
		// synchronous assertion here would pass even against a regression
		await sleep(500);
		expect(probe.consumerStoppedCalls).toEqual([]);
	});

	it("keeps delivering messages when the broker probe throws", async () => {
		const topic = uniqueTopic();
		const sub = subscription(topic, "h");
		const broker = await start(sub, new ThrowingBrokerProbe());
		const received: DeliveredMessage[] = [];
		await broker.consume(sub, async (msg) => {
			received.push(msg);
			await msg.ack();
		});

		await broker.publish(new Topic(topic), encode("hi"));

		await waitFor(() => received.length === 1, {
			message: "a throwing broker probe must not break delivery",
		});
	});
});
