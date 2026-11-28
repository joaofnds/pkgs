import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { NatsStreamsBroker, streamFor, subjectFor } from "../src/index";
import { NatsHarness } from "./support/nats-harness";

function subscription(
	topic: Topic,
	name: string,
	namespace?: string,
	delivery = DeliveryMode.Competing,
): Subscription {
	return new Subscription({
		topic,
		name,
		namespace,
		delivery,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		startFrom: "beginning",
	});
}

async function recordDeliveries(broker: NatsStreamsBroker, sub: Subscription) {
	const deliveries: { bytes: number[]; instanceId?: string }[] = [];
	await broker.consume(sub, async (message) => {
		await message.ack();
		deliveries.push({
			bytes: Array.from(message.body),
			instanceId: message.instanceId,
		});
	});
	return deliveries;
}

describe(NatsStreamsBroker, () => {
	it("delivers a literal wildcard topic without binding to other topics", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker();
		const wildcard = new Topic(">");
		const sub = subscription(wildcard, "literal-wildcard");
		const other = new Topic("wildcard-control");

		await broker.publish(other, new Uint8Array([1]));
		await broker.publish(wildcard, new Uint8Array([2]));
		const received = await recordDeliveries(broker, sub);

		await waitFor(() => received.length > 0);
		expect(received).toEqual([{ bytes: [2], instanceId: undefined }]);
	});

	it.each([
		["folded punctuation", undefined, "a.b", undefined, "a_b"],
		["namespace separators", "ns:a", "b", "ns", "a:b"],
		["absent namespace", undefined, "ns:b", "ns", "b"],
	] as const)(
		"isolates subscriptions with %s",
		async (_case, firstNamespace, firstName, secondNamespace, secondName) => {
			await using harness = await NatsHarness.start();
			const broker = await harness.startBroker();
			const topic = new Topic(uniqueTopic());
			const first = await recordDeliveries(
				broker,
				subscription(topic, firstName, firstNamespace),
			);
			const second = await recordDeliveries(
				broker,
				subscription(topic, secondName, secondNamespace),
			);

			await broker.publish(topic, new Uint8Array([1]));

			await waitFor(() => first.length + second.length >= 2);
			expect([first, second]).toEqual([
				[{ bytes: [1], instanceId: undefined }],
				[{ bytes: [1], instanceId: undefined }],
			]);
		},
	);

	it("owns independent durables when a competing name matches a broadcast name plus instance", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker({}, harness.probe, {
			instanceId: "node",
		});
		const topic = new Topic(uniqueTopic());
		const competing = await recordDeliveries(
			broker,
			subscription(topic, "worker__node"),
		);
		const broadcast = await recordDeliveries(
			broker,
			subscription(topic, "worker", undefined, DeliveryMode.Broadcast),
		);

		await broker.publish(topic, new Uint8Array([1]));

		await waitFor(() => competing.length + broadcast.length >= 2);
		expect([competing, broadcast]).toEqual([
			[{ bytes: [1], instanceId: undefined }],
			[{ bytes: [1], instanceId: "node" }],
		]);
	});

	it("isolates broadcast instances whose IDs formerly folded together", async () => {
		await using harness = await NatsHarness.start();
		const firstBroker = await harness.startBroker({}, harness.probe, {
			instanceId: "node.a",
		});
		const secondBroker = await harness.startBroker({}, harness.probe, {
			instanceId: "node_a",
		});
		const topic = new Topic(uniqueTopic());
		const sub = subscription(
			topic,
			"worker",
			undefined,
			DeliveryMode.Broadcast,
		);
		const first = await recordDeliveries(firstBroker, sub);
		const second = await recordDeliveries(secondBroker, sub);

		await firstBroker.publish(topic, new Uint8Array([1]));

		await waitFor(() => first.length + second.length >= 2);
		expect([first, second]).toEqual([
			[{ bytes: [1], instanceId: "node.a" }],
			[{ bytes: [1], instanceId: "node_a" }],
		]);
	});

	it("routes a live topic and broadcast parking for two instances independently", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker();
		const topic = new Topic(uniqueTopic());
		const target = subscription(
			topic,
			"worker",
			"ns:*>",
			DeliveryMode.Broadcast,
		);
		const firstParking = target.parkingTopic("node.a");
		const secondParking = target.parkingTopic("node_a");

		await broker.publish(topic, new Uint8Array([1]));
		await broker.publish(firstParking, new Uint8Array([2]));
		await broker.publish(secondParking, new Uint8Array([3]));
		const live = await recordDeliveries(broker, subscription(topic, "read"));
		const first = await recordDeliveries(
			broker,
			subscription(firstParking, "read"),
		);
		const second = await recordDeliveries(
			broker,
			subscription(secondParking, "read"),
		);

		await waitFor(() => live.length + first.length + second.length >= 3);
		expect([live, first, second]).toEqual([
			[{ bytes: [1], instanceId: undefined }],
			[{ bytes: [2], instanceId: undefined }],
			[{ bytes: [3], instanceId: undefined }],
		]);
	});

	it("keeps the same topic and subscription independent across generations", async () => {
		await using harness = await NatsHarness.start();
		const firstBroker = await harness.startBroker({}, harness.probe, {
			generation: "blue.v2",
		});
		const secondBroker = await harness.startBroker({}, harness.probe, {
			generation: "blue_v2",
		});
		const topic = new Topic(uniqueTopic());
		const sub = subscription(topic, "worker");

		await firstBroker.publish(topic, new Uint8Array([1]));
		await secondBroker.publish(topic, new Uint8Array([2]));
		const first = await recordDeliveries(firstBroker, sub);
		const second = await recordDeliveries(secondBroker, sub);

		await waitFor(() => first.length + second.length >= 2);
		expect([first, second]).toEqual([
			[{ bytes: [1], instanceId: undefined }],
			[{ bytes: [2], instanceId: undefined }],
		]);
	});

	it("refuses to bind a durable under a conflicting acknowledgement deadline", async () => {
		await using harness = await NatsHarness.start();
		const first = await harness.startBroker();
		const second = await harness.startBroker({}, harness.probe, {
			ackWait: 3000,
		});
		const sub = subscription(new Topic(uniqueTopic()), "worker");
		await first.consume(sub, async () => {});

		await expect(second.consume(sub, async () => {})).rejects.toMatchObject({
			name: InvalidFlumeConfigurationError.name,
			field: "nats.consumer.ack_wait",
		});
	});

	it("refuses to bind a durable under a conflicting start policy", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker();
		const beginning = subscription(new Topic(uniqueTopic()), "worker");
		const freshOnly = new Subscription({ ...beginning, startFrom: "new" });
		await broker.consume(beginning, async () => {});

		await expect(
			broker.consume(freshOnly, async () => {}),
		).rejects.toMatchObject({
			name: InvalidFlumeConfigurationError.name,
			field: "nats.consumer.start_policy",
		});
	});

	it("refuses to bind a durable under a conflicting retry budget", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker();
		const sub = subscription(new Topic(uniqueTopic()), "worker");
		const moreAttempts = new Subscription({
			...sub,
			retry: new RetryPolicy({ maxAttempts: 2 }),
		});
		await broker.consume(sub, async () => {});

		await expect(
			broker.consume(moreAttempts, async () => {}),
		).rejects.toMatchObject({
			name: InvalidFlumeConfigurationError.name,
			field: "nats.consumer.max_attempts",
		});
	});

	it("rejects an excessive durable name before creating its stream", async () => {
		const generation = "long-durable";
		await using harness = await NatsHarness.start("shared", { generation });
		const broker = await harness.startBroker();
		const topic = new Topic("t".repeat(128));
		const sub = subscription(topic, "s".repeat(128));

		await expect(broker.consume(sub, async () => {})).rejects.toBeInstanceOf(
			InvalidFlumeConfigurationError,
		);
		await expect(
			harness.jsm.streams.info(streamFor(generation).name),
		).rejects.toMatchObject({
			code: JetStreamApiCodes.StreamNotFound,
		});
	});

	it("rejects an excessive subject before creating its stream", async () => {
		const generation = "g".repeat(128);
		await using harness = await NatsHarness.start("shared", { generation });
		const broker = await harness.startBroker();
		const topic = new Topic("t".repeat(128));

		await expect(
			broker.publish(topic, new Uint8Array([1])),
		).rejects.toMatchObject({
			outcome: "refused",
			cause: expect.any(InvalidFlumeConfigurationError),
		});
		await expect(
			harness.jsm.streams.info(streamFor(generation).name),
		).rejects.toMatchObject({
			code: JetStreamApiCodes.StreamNotFound,
		});
	});

	it.each([
		{ role: "live", maximum: MAX_LIVE_FRAME_BYTES },
		{ role: "parking", maximum: MAX_PARKING_FRAME_BYTES },
	] as const)(
		"bounds $role bytes before storing a frame",
		async ({ role, maximum }) => {
			const generation = `frame-${role}`;
			await using harness = await NatsHarness.start("shared", { generation });
			const broker = await harness.startBroker();
			const live = new Topic(uniqueTopic());
			const topic =
				role === "live" ? live : subscription(live, "worker").parkingTopic();
			const stream = streamFor(generation, role);

			await expect(
				broker.publish(topic, new Uint8Array(maximum + 1)),
			).rejects.toMatchObject({
				outcome: "refused",
				cause: expect.any(FrameTooLargeError),
			});
			await expect(harness.jsm.streams.info(stream.name)).rejects.toMatchObject(
				{
					code: JetStreamApiCodes.StreamNotFound,
				},
			);
			await broker.publish(topic, new Uint8Array(maximum));
			const record = await harness.jsm.streams.getMessage(stream.name, {
				last_by_subj: subjectFor(topic, generation),
			});

			expect(record?.data.byteLength).toBe(maximum);
		},
	);

	it("snapshots an accepted byte view before awaiting JetStream", async () => {
		const generation = "frame-snapshot";
		await using harness = await NatsHarness.start("shared", { generation });
		const broker = await harness.startBroker();
		const topic = new Topic(uniqueTopic());
		const backing = new ArrayBuffer(1, {
			maxByteLength: MAX_LIVE_FRAME_BYTES + 1,
		});
		const bytes = new Uint8Array(backing);
		bytes[0] = 5;
		const publishing = broker.publish(topic, bytes);
		backing.resize(MAX_LIVE_FRAME_BYTES + 1);
		bytes[0] = 8;

		await publishing;
		const record = await harness.jsm.streams.getMessage(
			streamFor(generation).name,
			{
				last_by_subj: subjectFor(topic, generation),
			},
		);
		expect(record?.data).toEqual(Uint8Array.of(5));
	});

	it("reports an oversized foreign frame without passing it to delivery", async () => {
		await using harness = await NatsHarness.start();
		const broker = await harness.startBroker();
		const topic = new Topic(uniqueTopic());
		const received = await recordDeliveries(
			broker,
			subscription(topic, "worker"),
		);

		await harness.js.publish(
			subjectFor(topic),
			new Uint8Array(MAX_LIVE_FRAME_BYTES + 1),
		);
		await broker.publish(topic, new Uint8Array([1]));

		await waitFor(
			() => harness.probe.deliveryFailures.length > 0 && received.length > 0,
		);
		expect(harness.probe.deliveryFailures[0]).toMatchObject({
			name: FrameTooLargeError.name,
		});
		expect(received).toEqual([{ bytes: [1], instanceId: undefined }]);
	});
});
