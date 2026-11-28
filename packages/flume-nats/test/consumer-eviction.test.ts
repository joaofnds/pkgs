import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import {
	JetStreamManager,
	jetstream,
	jetstreamManager,
} from "@nats-io/jetstream";
import { NatsConnection } from "@nats-io/nats-core";
import { connect } from "@nats-io/transport-node";
import { consumeOptionsFor, IDLE_HEARTBEAT_MS } from "../src/consume-options";
import { ConsumerDrain } from "../src/consumer-drain";
import { ConsumerRegistry } from "../src/consumer-registry";
import {
	deliverPolicyFor,
	ensureConsumer,
	ensureStream,
} from "../src/jetstream-topology";
import { ConsumerAddress } from "../src/nats-address";
import { NoopBrokerProbe } from "../src/noop-broker-probe";
import { competingAddress } from "../src/test-support/addresses";

const NATS_URL = "nats://localhost:4223";

function subscription(topicName: string): Subscription {
	return new Subscription({
		topic: new Topic(topicName),
		name: "h",
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

describe("ConsumerRegistry against a live JetStream consumer", () => {
	let admin: NatsConnection;
	let jsm: JetStreamManager;
	let address: ConsumerAddress;

	beforeEach(async () => {
		admin = await connect({ servers: NATS_URL });
		jsm = await jetstreamManager(admin);
		const sub = subscription(uniqueTopic());
		address = competingAddress(sub);
		await ensureStream(jsm, address.stream);
		await ensureConsumer(jsm, address, {
			ackWaitMs: 2000,
			maxAttempts: sub.retry.maxAttempts,
			startPolicy: deliverPolicyFor(sub),
		});
	}, 30_000);

	afterEach(async () => {
		await jsm.consumers.delete(address.stream.name, address.durable);
		await admin.close();
	}, 30_000);

	it("drops the entry when the connection closes under the consumer", async () => {
		const nc = await connect({ servers: NATS_URL });
		const js = jetstream(nc);
		const consumer = await js.consumers.get(
			address.stream.name,
			address.durable,
		);
		const messages = await consumer.consume(
			consumeOptionsFor({ concurrency: 1, idleHeartbeat: IDLE_HEARTBEAT_MS }),
		);
		const registry = new ConsumerRegistry();
		registry.add(messages);
		void new ConsumerDrain(new NoopBrokerProbe(), 1, nc, () =>
			registry.stopRequested(messages),
		).drain(messages, address, async () => {});

		await nc.close();

		await waitFor(() => registry.size === 0);
		expect(registry.size).toBe(0);
	});
});
