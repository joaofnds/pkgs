import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	SettlementUnconfirmedError,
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
			{
				nats: { servers: proxy.url },
				ackWait: ACK_WAIT_MS,
				transport: { settlement: { timeoutMs: 300 } },
			},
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

	it("reports unconfirmed after JetStream settles the record but its reply is lost", async () => {
		const delivery = Promise.withResolvers<DeliveredMessage>();
		await broker.consume(sub, async (message) => delivery.resolve(message));
		await broker.publish(sub.topic, new TextEncoder().encode("delivered"));
		const message = await delivery.promise;
		const dropped = proxy.dropRepliesAfter(ACK_PAYLOAD);

		const first = message.ack();
		expect(message.ack()).toBe(first);
		await dropped;
		await expect(first).rejects.toBeInstanceOf(SettlementUnconfirmedError);
		expect(await ackPending()).toBe(0);
		await expect(message.ack()).rejects.toBeInstanceOf(
			SettlementUnconfirmedError,
		);
	});

	it("treats a native refusal to confirm a previously released message as unconfirmed", async () => {
		const delivery = Promise.withResolvers<DeliveredMessage>();
		await broker.consume(sub, async (message) => delivery.resolve(message));
		await broker.publish(sub.topic, new TextEncoder().encode("released"));
		const message = await delivery.promise;
		await message.nack();

		await expect(message.ack()).rejects.toBeInstanceOf(
			SettlementUnconfirmedError,
		);
	});

	it("refuses a held handler's NAK after the original socket reconnects", async () => {
		const received = Promise.withResolvers<DeliveredMessage>();
		await broker.consume(sub, async (msg) => received.resolve(msg));
		await broker.publish(sub.topic, Uint8Array.of(1));
		const message = await received.promise;
		proxy.sever();
		await waitFor(() => probe.reconnectedCount > 0);

		await expect(message.nack()).rejects.toBeInstanceOf(
			SettlementUnconfirmedError,
		);
		expect(await ackPending()).toBe(1);
		expect(
			(await jsm.consumers.info(LIVE_STREAM.name, durable())).num_redelivered,
		).toBe(0);
	});

	describe("when the connection is stalled", () => {
		let acked: boolean;
		let failure: unknown;

		beforeEach(async () => {
			acked = false;
			failure = undefined;
			await broker.consume(sub, async (msg: DeliveredMessage) => {
				try {
					await Promise.all([msg.ack(), msg.ack()]);
					acked = true;
				} catch (cause) {
					failure = cause;
				}
			});
			proxy.stallOn(ACK_PAYLOAD);
		}, 30_000);

		it("keeps settlement pending until the server confirms the ack", async () => {
			await broker.publish(sub.topic, new TextEncoder().encode("held"));

			await waitFor(() => proxy.isStalled);
			expect(acked).toBe(false);
			expect(await ackPending()).toBe(1);
		});

		it("reports unconfirmed settlement when its deadline expires", async () => {
			await broker.publish(sub.topic, new TextEncoder().encode("held"));
			await waitFor(() => failure !== undefined);

			expect(acked).toBe(false);
			expect(await ackPending()).toBe(1);
			expect(failure).toBeInstanceOf(SettlementUnconfirmedError);
		});

		it("delivers the held ack once the stall lifts", async () => {
			await broker.publish(sub.topic, new TextEncoder().encode("held"));
			await waitFor(() => proxy.isStalled);

			proxy.resume();
			await waitFor(() => acked);

			await waitFor(async () => (await ackPending()) === 0, {
				message: "the held ack should reach the server once the stall lifts",
			});
		});
	});
});
