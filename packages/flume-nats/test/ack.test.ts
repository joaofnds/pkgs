import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { JetStreamManager, jetstreamManager } from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { NatsStreamsBroker } from "../src/index";
import { competingAddress, LIVE_STREAM } from "../src/test-support/addresses";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";

const NATS_URL = "nats://localhost:4223";
// the payload JetStream's client publishes for an ack
const ACK_PAYLOAD = "+ACK";
// long enough that the server never redelivers while the test holds the ack
const ACK_WAIT_MS = 30_000;

describe("NatsDeliveredMessage", () => {
	let proxy: FaultProxy;
	let admin: NatsConnection;
	let jsm: JetStreamManager;
	let broker: NatsStreamsBroker;
	let probe: RecordingBrokerProbe;
	let sub: Subscription;

	beforeEach(async () => {
		proxy = await FaultProxy.start(NATS_URL);
		admin = await connect({ servers: NATS_URL });
		jsm = await jetstreamManager(admin);
		probe = new RecordingBrokerProbe();
		broker = new NatsStreamsBroker(
			{ nats: { servers: proxy.url }, ackWait: ACK_WAIT_MS },
			probe,
		);
		await broker.connect();
		sub = new Subscription({
			topic: new Topic(uniqueTopic()),
			name: "stalled-ack",
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
		});
	}, 30_000);

	afterEach(async () => {
		proxy.resume();
		try {
			await broker.close();
		} finally {
			try {
				await jsm.consumers.delete(LIVE_STREAM.name, durable()).catch(() => {});
				await admin.close();
			} finally {
				proxy.close();
			}
		}
	}, 30_000);

	// a competing durable ignores the instance id
	const durable = (): string => competingAddress(sub).durable;

	async function ackPending(): Promise<number> {
		const info = await jsm.consumers.info(LIVE_STREAM.name, durable());
		return info.num_ack_pending;
	}

	describe("when the connection is stalled", () => {
		let acked: boolean;

		beforeEach(async () => {
			acked = false;
			await broker.consume(sub, async (msg: DeliveredMessage) => {
				await msg.ack();
				acked = true;
			});
			proxy.stallOn(ACK_PAYLOAD);
		}, 30_000);

		it("resolves ack() before the server has the ack", async () => {
			await broker.publish(sub.topic, new TextEncoder().encode("held"));

			await waitFor(() => acked, {
				message: "ack() should resolve with the connection stalled",
			});
			expect(await ackPending()).toBe(1);
		});

		it("delivers the held ack once the stall lifts", async () => {
			await broker.publish(sub.topic, new TextEncoder().encode("held"));
			await waitFor(() => acked);

			proxy.resume();

			await waitFor(async () => (await ackPending()) === 0, {
				message: "the held ack should reach the server once the stall lifts",
			});
		});
	});
});
