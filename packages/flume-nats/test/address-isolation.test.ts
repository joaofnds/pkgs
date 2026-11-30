import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	encodeAddressPart,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiError } from "@nats-io/jetstream";
import { addressFor, NatsStreamsBroker, subjectFor } from "../src/index";
import { durableAddressFor } from "../src/nats-address";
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
	it("encodes routing syntax as literal data and refuses wildcard registration", async () => {
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
		});
		const wildcard = new Topic(">");
		const { subject, stream } = addressFor(wildcard, harness.generation);
		expect(subject.split(".")).not.toContain(">");
		await expect(harness.provision({ topics: [wildcard] })).rejects.toThrow();
		await expect(harness.jsm.streams.info(stream.name)).rejects.toHaveProperty(
			"code",
			10059,
		);
	});

	it.each([
		["folded punctuation", undefined, "a.b", undefined, "a_b"],
		["namespace separators", "ns:a", "b", "ns", "a:b"],
		["absent namespace", undefined, "ns:b", "ns", "b"],
	] as const)(
		"isolates subscriptions with %s",
		async (_case, firstNamespace, firstName, secondNamespace, secondName) => {
			await using harness = await NatsHarness.start();

			const topic = new Topic(uniqueTopic());
			const firstSub = subscription(topic, firstName, firstNamespace),
				secondSub = subscription(topic, secondName, secondNamespace);
			await harness.provision({ subscriptions: [firstSub, secondSub] });
			const broker = await harness.startBroker();
			const first = await recordDeliveries(broker, firstSub);
			const second = await recordDeliveries(broker, secondSub);

			await broker.publish(topic, new Uint8Array([1]));

			await waitFor(() => first.length + second.length >= 2);
			expect([first, second]).toEqual([
				[{ bytes: [1], instanceId: undefined }],
				[{ bytes: [1], instanceId: undefined }],
			]);
		},
	);

	it("routes topics that differ only by a dot and an underscore to separate subscriptions", async () => {
		await using harness = await NatsHarness.start("shared", {
			generation: uniqueTopic(),
		});
		const dotted = subscription(new Topic("user.created"), "worker"),
			underscored = subscription(new Topic("user_created"), "worker");
		const [dottedAddress, underscoredAddress] = [dotted, underscored].map(
			(sub) => durableAddressFor(sub, harness.generation, undefined),
		);
		expect(dottedAddress.stream.name).not.toBe(underscoredAddress.stream.name);
		expect(dottedAddress.subject).not.toBe(underscoredAddress.subject);
		await harness.provision({ subscriptions: [dotted, underscored] });
		const broker = await harness.startBroker();
		const first = await recordDeliveries(broker, dotted);
		const second = await recordDeliveries(broker, underscored);

		await broker.publish(dotted.topic, new Uint8Array([1]));
		await broker.publish(underscored.topic, new Uint8Array([2]));

		await waitFor(() => first.length + second.length >= 2);
		expect([first, second]).toEqual([
			[{ bytes: [1], instanceId: undefined }],
			[{ bytes: [2], instanceId: undefined }],
		]);
	});

	it("owns independent durables when a competing name matches a broadcast name plus instance", async () => {
		await using harness = await NatsHarness.start();
		const topic = new Topic(uniqueTopic());
		const shared = subscription(topic, "worker__node"),
			perNode = subscription(
				topic,
				"worker",
				undefined,
				DeliveryMode.Broadcast,
			);
		await harness.provision({
			subscriptions: [shared, { sub: perNode, instanceId: "node" }],
		});
		const broker = await harness.startBroker({}, harness.probe, {
			instanceId: "node",
		});
		const competing = await recordDeliveries(broker, shared);
		const broadcast = await recordDeliveries(broker, perNode);

		await broker.publish(topic, new Uint8Array([1]));

		await waitFor(() => competing.length + broadcast.length >= 2);
		expect([competing, broadcast]).toEqual([
			[{ bytes: [1], instanceId: undefined }],
			[{ bytes: [1], instanceId: "node" }],
		]);
	});

	it("isolates broadcast instances whose IDs formerly folded together", async () => {
		await using harness = await NatsHarness.start();
		const topic = new Topic(uniqueTopic());
		const sub = subscription(
			topic,
			"worker",
			undefined,
			DeliveryMode.Broadcast,
		);
		await harness.provision({
			subscriptions: [
				{ sub, instanceId: "node.a" },
				{ sub, instanceId: "node_a" },
			],
		});
		const firstBroker = await harness.startBroker({}, harness.probe, {
			instanceId: "node.a",
		});
		const secondBroker = await harness.startBroker({}, harness.probe, {
			instanceId: "node_a",
		});
		const first = await recordDeliveries(firstBroker, sub);
		const second = await recordDeliveries(secondBroker, sub);

		await firstBroker.publish(topic, new Uint8Array([1]));

		await waitFor(() => first.length + second.length >= 2);
		expect([first, second]).toEqual([
			[{ bytes: [1], instanceId: "node.a" }],
			[{ bytes: [1], instanceId: "node_a" }],
		]);
	});

	it("keeps a same-named broadcast subscription on another topic delivering after its namesake's host stops", async () => {
		await using harness = await NatsHarness.start();
		const orders = subscription(
			new Topic(uniqueTopic()),
			"cache",
			undefined,
			DeliveryMode.Broadcast,
		);
		const receipts = subscription(
			new Topic(uniqueTopic()),
			"cache",
			undefined,
			DeliveryMode.Broadcast,
		);
		await harness.provision({
			subscriptions: [
				{ sub: orders, instanceId: "node" },
				{ sub: receipts, instanceId: "node" },
			],
		});
		const ordersHost = await harness.startBroker({}, harness.probe, {
			instanceId: "node",
		});
		const receiptsHost = await harness.startBroker({}, harness.probe, {
			instanceId: "node",
		});
		await recordDeliveries(ordersHost, orders);
		const delivered = await recordDeliveries(receiptsHost, receipts);

		await ordersHost.close();
		await receiptsHost.publish(receipts.topic, new Uint8Array([1]));

		await waitFor(() => delivered.length === 1);
		expect(delivered).toEqual([{ bytes: [1], instanceId: "node" }]);
		const { stream, durable } = durableAddressFor(
			orders,
			harness.generation,
			"node",
		);
		expect((await harness.jsm.consumers.info(stream.name, durable)).name).toBe(
			durable,
		);
	});

	it("routes a live topic and broadcast parking for two instances independently", async () => {
		await using harness = await NatsHarness.start();

		const topic = new Topic(uniqueTopic());
		const target = subscription(
			topic,
			"worker",
			"ns:*>",
			DeliveryMode.Broadcast,
		);
		const firstParking = target.parkingTopic("node.a");
		const secondParking = target.parkingTopic("node_a");

		const reader = subscription(topic, "read");
		await harness.provision({
			subscriptions: [
				reader,
				{ sub: target, instanceId: "node.a" },
				{ sub: target, instanceId: "node_a" },
			],
		});
		const broker = await harness.startBroker();
		await broker.publish(topic, new Uint8Array([1]));
		await broker.publish(firstParking, new Uint8Array([2]));
		await broker.publish(secondParking, new Uint8Array([3]));
		const live = await recordDeliveries(broker, reader);
		await waitFor(() => live.length === 1);
		expect(live).toEqual([{ bytes: [1], instanceId: undefined }]);
		for (const [parking, expected] of [
			[firstParking, 2],
			[secondParking, 3],
		] as const) {
			const record = await harness.jsm.streams.getMessage(
				addressFor(parking, harness.generation).stream.name,
				{ seq: 1 },
			);
			expect(record?.data).toEqual(Uint8Array.of(expected));
		}
	});

	it("keeps the same topic and subscription independent across generations", async () => {
		await using harness = await NatsHarness.start();
		const topic = new Topic(uniqueTopic());
		const sub = subscription(topic, "worker");

		await harness.provision({ generation: "blue.v2", subscriptions: [sub] });
		const firstBroker = await harness.startBroker({}, harness.probe, {
			generation: "blue.v2",
		});
		await harness.provision({ generation: "blue_v2", subscriptions: [sub] });
		const secondBroker = await harness.startBroker({}, harness.probe, {
			generation: "blue_v2",
		});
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
		const sub = subscription(new Topic(uniqueTopic()), "worker");
		await harness.provision({ subscriptions: [sub] });
		const first = await harness.startBroker();
		await first.consume(sub, async () => {});
		await expect(
			harness.startBroker({}, harness.probe, { ackWait: 3000 }),
		).rejects.toMatchObject({ field: "nats.ackWait" });
	});

	it("refuses to bind a durable under a conflicting start policy", async () => {
		await using harness = await NatsHarness.start();

		const beginning = subscription(new Topic(uniqueTopic()), "worker");
		const freshOnly = new Subscription({ ...beginning, startFrom: "new" });
		await harness.provision({ subscriptions: [beginning] });
		const broker = await harness.startBroker();
		await broker.consume(beginning, async () => {});

		await expect(
			broker.consume(freshOnly, async () => {}),
		).rejects.toMatchObject({
			name: "TopologyMismatchError",
			field: "subscription.startFrom",
		});
	});

	it("refuses to bind a durable under a conflicting retry budget", async () => {
		await using harness = await NatsHarness.start();

		const sub = subscription(new Topic(uniqueTopic()), "worker");
		const moreAttempts = new Subscription({
			...sub,
			retry: new RetryPolicy({ maxAttempts: 2 }),
		});
		await harness.provision({ subscriptions: [sub] });
		const broker = await harness.startBroker();
		await broker.consume(sub, async () => {});

		await expect(
			broker.consume(moreAttempts, async () => {}),
		).rejects.toMatchObject({
			name: "TopologyMismatchError",
			field: "subscription.maxAttempts",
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
		expect(
			await harness.jsm.streams
				.list(`flume_v3.${encodeAddressPart(generation)}.>`)
				.next(),
		).toEqual([]);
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
		expect(
			await harness.jsm.streams
				.list(`flume_v3.${encodeAddressPart(generation)}.>`)
				.next(),
		).toEqual([]);
	});

	it.each([
		{ role: "live", maximum: MAX_LIVE_FRAME_BYTES },
		{ role: "parking", maximum: MAX_PARKING_FRAME_BYTES },
	] as const)(
		"bounds $role bytes before storing a frame",
		async ({ role, maximum }) => {
			const generation = `frame-${role}`;
			await using harness = await NatsHarness.start("shared", { generation });

			const live = new Topic(uniqueTopic());
			const sub = subscription(live, "worker");
			const topic = role === "live" ? live : sub.parkingTopic();
			await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker();
			await broker.consume(sub, (message) => message.ack());
			const stream = addressFor(topic, generation).stream;

			await expect(
				broker.publish(topic, new Uint8Array(maximum + 1)),
			).rejects.toMatchObject({
				outcome: "refused",
				cause: expect.any(FrameTooLargeError),
			});
			expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
				0,
			);
			await broker.publish(topic, new Uint8Array(maximum));
			const record = await harness.jsm.streams.getMessage(stream.name, {
				last_by_subj: subjectFor(topic, generation),
			});

			expect(record?.data.byteLength).toBe(maximum);
			const subject = subjectFor(topic, generation);
			const parkingHeaders =
				role === "parking"
					? Buffer.byteLength(
							`Flume-Park-Id: ${"f".repeat(64)}\r\nNats-Expected-Last-Sequence: ${Number.MAX_SAFE_INTEGER}\r\n`,
						)
					: 0;
			await expect(
				harness.js.publish(
					subject,
					new Uint8Array(maximum + parkingHeaders + 1),
					{
						expect: { streamName: stream.name },
					},
				),
			).rejects.toBeInstanceOf(JetStreamApiError);
			const stored = await harness.jsm.streams.info(stream.name);
			expect(stored.state.messages).toBe(1);
			const headerBytes = Buffer.byteLength(
				`NATS/1.0\r\nNats-Expected-Stream: ${stream.name}\r\n\r\n`,
			);
			expect(stored.config.max_msg_size).toBe(
				maximum + headerBytes + parkingHeaders,
			);
			expect(
				await harness.js.publish(
					subject,
					new Uint8Array(stored.config.max_msg_size),
				),
			).toMatchObject({ stream: stream.name, seq: 2 });
			await expect(
				harness.js.publish(
					subject,
					new Uint8Array(stored.config.max_msg_size + 1),
				),
			).rejects.toBeInstanceOf(JetStreamApiError);
			expect((await harness.jsm.streams.info(stream.name)).state.messages).toBe(
				2,
			);
		},
	);

	it("snapshots an accepted byte view before awaiting JetStream", async () => {
		const generation = "frame-snapshot";
		await using harness = await NatsHarness.start("shared", { generation });

		const topic = new Topic(uniqueTopic());
		await harness.provision({ topics: [topic] });
		const broker = await harness.startBroker();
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
			addressFor(topic, generation).stream.name,
			{
				last_by_subj: subjectFor(topic, generation),
			},
		);
		expect(record?.data).toEqual(Uint8Array.of(5));
	});

	it("delivers the invalid native frame for quarantine and preserves its healthy neighbour", async () => {
		await using harness = await NatsHarness.start();
		const topic = new Topic(uniqueTopic());
		const sub = subscription(topic, "worker");
		await harness.provision({ subscriptions: [sub] });
		const broker = await harness.startBroker();
		const received: DeliveredMessage[] = [];
		await broker.consume(sub, async (msg) => {
			received.push(msg);
			if (!msg.invalidFrame) await msg.ack();
		});

		const bytes = new Uint8Array(MAX_LIVE_FRAME_BYTES + 1);
		await harness.js.publish(subjectFor(topic), bytes);
		await broker.publish(topic, Uint8Array.of(1));

		await waitFor(() => received.length === 2);
		expect(received[0].invalidFrame).toMatchObject({
			format: "native-body",
			cause: expect.any(FrameTooLargeError),
		});
		expect(received[0].body).toEqual(bytes);
		expect(received[1].invalidFrame).toBeUndefined();
		expect(received[1].body).toEqual(Uint8Array.of(1));
	});
});
