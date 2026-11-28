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
import { addressFor } from "../src/nats-address";
import { competingAddress } from "../src/test-support/addresses";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { RegisteredFixture } from "./support/registered-topology";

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
		sub = new Subscription({
			topic: new Topic(uniqueTopic()),
			name: "stalled-ack",
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
		});
		const topology = await RegisteredFixture.provision(jsm, {
			subscriptions: [sub],
			ackWaitMs: ACK_WAIT_MS,
		});
		broker = new NatsStreamsBroker(
			{
				nats: { servers: proxy.url },
				topology,
				ackWait: ACK_WAIT_MS,
				concurrency: 1,
				transport: { settlement: { timeoutMs: 300 } },
			},
			probe,
		);
		await broker.connect();
	}, 30_000);

	afterEach(async () => {
		proxy.resume();
		try {
			await broker.close();
		} finally {
			try {
				await jsm.consumers
					.delete(competingAddress(sub).stream.name, durable())
					.catch(() => {});
				await admin.close();
			} finally {
				proxy.close();
			}
		}
	}, 30_000);

	// a competing durable ignores the instance id
	const durable = (): string => competingAddress(sub).durable;

	async function ackPending(): Promise<number> {
		const info = await jsm.consumers.info(
			competingAddress(sub).stream.name,
			durable(),
		);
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
			(await jsm.consumers.info(competingAddress(sub).stream.name, durable()))
				.num_redelivered,
		).toBe(0);
	});

	it("rechecks a held parking write after its consumer stops", async () => {
		const received = Promise.withResolvers<DeliveredMessage>();
		const handle = await broker.consume(sub, async (msg) =>
			received.resolve(msg),
		);
		await broker.publish(sub.topic, Uint8Array.of(1));
		const message = await received.promise;
		const parking = sub.parkingTopic();
		const stream = addressFor(parking).stream.name;
		await expect(
			message.park(sub.topic, Uint8Array.of(2)),
		).rejects.toMatchObject({ outcome: "refused" });

		const inspected = proxy.stallOn(`$JS.API.STREAM.INFO.${stream}`);
		const attempt = message.park(parking, Uint8Array.of(3));
		await inspected;
		const stopped = handle.stop();
		proxy.resume();
		await expect(attempt).rejects.toMatchObject({ outcome: "refused" });
		await stopped;
		expect((await jsm.streams.info(stream)).state.messages).toBe(0);
		expect(await ackPending()).toBe(1);
		await broker.publish(parking, Uint8Array.of(4));
		expect((await jsm.streams.getMessage(stream, { seq: 1 }))?.data).toEqual(
			Uint8Array.of(4),
		);
	});

	it("parks only on the socket that received a buffered delivery", async () => {
		const first = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const buffered = Promise.withResolvers<DeliveredMessage>();
		const fresh = Promise.withResolvers<DeliveredMessage>();
		const parking = sub.parkingTopic();
		const stream = addressFor(parking).stream.name;
		await broker.consume(sub, async (msg) => {
			if (msg.id === "1") {
				first.resolve();
				await release.promise;
			} else if (msg.id === "2") buffered.resolve(msg);
			else fresh.resolve(msg);
		});
		try {
			await broker.publish(sub.topic, Uint8Array.of(1));
			await first.promise;
			await broker.publish(sub.topic, Uint8Array.of(2));
			await waitFor(async () => (await ackPending()) === 2);
			// The independent server has issued both deliveries. A confirmed publish on
			// the same socket passes its second MSG while the first slot is held.
			await broker.publish(parking, Uint8Array.of(0));
			proxy.sever();
			await waitFor(() => probe.reconnectedCount > 0);
			release.resolve();
			const old = await buffered.promise;
			await expect(old.park(parking, Uint8Array.of(2))).rejects.toMatchObject({
				outcome: "refused",
			});
			expect((await jsm.streams.info(stream)).state.messages).toBe(1);
			await broker.publish(sub.topic, Uint8Array.of(3));
			const current = await fresh.promise;
			await current.park(parking, Uint8Array.of(3));
			expect((await jsm.streams.getMessage(stream, { seq: 2 }))?.data).toEqual(
				Uint8Array.of(3),
			);
			await current.ack();
		} finally {
			release.resolve();
		}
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
