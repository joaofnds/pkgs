import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	DeadLetter,
	DeliveryMode,
	Flume,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { BrokerNotConnectedError, RedisStreamsBroker } from "../src/index";
import {
	BrokerHarness,
	disconnectedOptions,
	REDIS_URL,
} from "./support/harness";

// Adapter-specific: the SISMEMBER idempotency gate and its {redriven, skipped}
// accounting are Redis mechanics. The portable redrive behavior (re-publish so
// the handler reprocesses; report zero on an empty stream) lives in the contract
// suite (conformance.test.ts via @joaofnds/flume-tck).

const NAMESPACE = "svc";

describe("dead-letter redrive (Redis-specific idempotency)", () => {
	let harness: BrokerHarness;
	let broker: RedisStreamsBroker;

	beforeEach(async () => {
		harness = await BrokerHarness.start({
			members: [
				{ name: "flaky", namespace: NAMESPACE, maxAttempts: 1 },
				...["replica:a", "replica:b"].map((instanceId) => ({
					name: "jobs:*>",
					namespace: NAMESPACE,
					delivery: DeliveryMode.Broadcast,
					instanceId,
					maxAttempts: 1,
				})),
			],
		});
		broker = harness.broker;
	}, 30_000);

	afterEach(async () => {
		await harness.stop();
	}, 30_000);

	const parkingTopic = (topic: string) =>
		new Topic(topic, {
			namespace: NAMESPACE,
			subscription: "flaky",
			delivery: DeliveryMode.Competing,
		});

	function parked(
		parking: Topic,
		eventId: string,
		body: Uint8Array,
	): Uint8Array {
		return new DeadLetter({
			body,
			details: {
				source: { cause: "attempts-exhausted", eventId },
				destination: parking.key(),
				deliveryCount: 2,
				parkedAt: new Date(0),
			},
		}).toBytes();
	}

	it("round-trips a non-UTF-8 body back onto the live topic", async () => {
		const topic = "orders";
		const parking = parkingTopic(topic);
		const body = Buffer.from([0xff, 0xfe, 0x00, 0x01, 0xfd, 0x80]);
		const frame = parked(parking, "1-0", body);
		await harness.maint.xAdd(harness.stream(parking), "*", {
			payload: Buffer.from(frame),
		});

		const result = await broker.redriveDeadLetters(parking);

		expect(result).toEqual({ redriven: 1, skipped: 0 });
		const entries = await harness.entries(topic);
		expect(entries).toHaveLength(1);
		expect(entries[0].payload).toEqual(body);
	});

	it("tracks redrive receipts separately for each broadcast parking address", async () => {
		const topic = new Topic("orders");
		const subscription = new Subscription({
			topic,
			name: "jobs:*>",
			namespace: NAMESPACE,
			delivery: DeliveryMode.Broadcast,
			retry: new RetryPolicy({ maxAttempts: 1 }),
			handler: { async handle() {} },
		});
		const first = subscription.parkingTopic("replica:a");
		const second = subscription.parkingTopic("replica:b");
		const body = Uint8Array.of(0xff);
		await broker.publish(first, parked(first, "same-event", body));
		await broker.publish(second, parked(second, "same-event", body));

		const firstResult = await broker.redriveDeadLetters(first);
		const secondResult = await broker.redriveDeadLetters(second);

		expect([firstResult, secondResult]).toEqual([
			{ redriven: 1, skipped: 0 },
			{ redriven: 1, skipped: 0 },
		]);
	});

	it("refuses a redrive on a broker that was never connected", async () => {
		const unconnected = new RedisStreamsBroker({
			...disconnectedOptions(),
			redis: { url: REDIS_URL },
		});

		await expect(
			unconnected.redriveDeadLetters(parkingTopic(uniqueTopic())),
		).rejects.toBeInstanceOf(BrokerNotConnectedError);
	});

	it("rejects a live topic as a parking source", async () => {
		await expect(
			broker.redriveDeadLetters(new Topic("orders")),
		).rejects.toBeInstanceOf(InvalidFlumeConfigurationError);
	});

	it("skips the same original ID on a second redrive", async () => {
		const topic = "orders";
		const parking = parkingTopic(topic);
		const handler = new RecordingHandler();
		handler.shouldFail = true;
		const flume = new Flume({
			namespace: NAMESPACE,
			broker,
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe: new FakeProbe(),
		});
		flume.on(topic, "flaky", handler, {
			retry: new RetryPolicy({ maxAttempts: 1 }),
		});
		await flume.start();

		await flume.emit(topic, new JsonRecord([["n", 1]]));
		await waitFor(() => handler.events.length === 1);
		await harness.makePendingEligible(
			topic,
			harness.group(topic, "flaky", { namespace: NAMESPACE }),
		);
		await waitFor(async () => (await harness.streamLength(parking)) > 0);

		handler.shouldFail = false;
		await broker.redriveDeadLetters(parking);
		await waitFor(() => handler.events.length === 2);

		const second = await broker.redriveDeadLetters(parking);

		expect(second).toEqual({ redriven: 0, skipped: 1 });
		expect(handler.events).toHaveLength(2);
	});
});
