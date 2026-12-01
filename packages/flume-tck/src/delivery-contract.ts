import { expect, it } from "bun:test";
import {
	Broker,
	DeadLetter,
	type DeliveredMessage,
	JsonRecord,
	Topic,
	TopologyManifest,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { Collector } from "./collector";
import { ContractFixture, encode } from "./contract-fixture";
import { uniqueTopic } from "./wait";

function parkingFrame(message: DeliveredMessage, destination: Topic) {
	return new DeadLetter({
		body: message.body,
		details: {
			source: { cause: "invalid-envelope", brokerId: message.id },
			destination: destination.key(),
			deliveryCount: message.deliveryCount,
			parkedAt: new Date(0),
		},
	}).toBytes();
}

export function registerDeliveryTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	registerFreshDeliveryTests(fixture);
	registerParkingTests(fixture);
	registerDeliveryBoundaryTests(fixture);
}

function registerFreshDeliveryTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("delivers a freshly published message with deliveryCount 1", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "h" }]);
		const broker = await fixture.broker();
		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver);

		await broker.publish(topic, encode("hello"));

		await fixture.waitFor(() => collector.messages.length >= 1);
		expect(collector.messages[0].deliveryCount).toBe(1);
		expect(collector.bodies()).toEqual(["hello"]);
	});

	it("round-trips a non-UTF-8 payload without corruption", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "h" }]);
		const broker = await fixture.broker();
		const payload = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0xfd, 0x80]);
		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver);

		await broker.publish(topic, payload);

		await fixture.waitFor(() => collector.messages.length >= 1);
		expect(collector.messages[0].body).toEqual(payload);
	});
}

async function abandonedDelivery<B extends Broker>(
	fixture: ContractFixture<B>,
	broker: B,
	topic: Topic,
	name: string,
): Promise<DeliveredMessage> {
	const abandoned = new Collector();
	abandoned.mode = "abandon";
	const running = await fixture.consume(
		broker,
		topic,
		name,
		abandoned.deliver,
		{ namespace: fixture.namespace },
	);

	await broker.publish(topic, encode("old"));
	await fixture.waitFor(() => abandoned.messages.length >= 1);
	await running.stop();

	return abandoned.messages[0];
}

async function heldDelivery<B extends Broker>(
	fixture: ContractFixture<B>,
	broker: B,
	topic: Topic,
	name: string,
	release: Promise<void>,
): Promise<DeliveredMessage> {
	let held: DeliveredMessage | undefined;
	await fixture.consume(
		broker,
		topic,
		name,
		async (msg) => {
			if (new TextDecoder().decode(msg.body) !== "current") {
				await msg.ack();
				return;
			}

			held = msg;
			await release;
		},
		{ namespace: fixture.namespace },
	);

	await broker.publish(topic, encode("current"));
	await fixture.waitFor(() => held !== undefined);
	if (!held) throw new Error("replacement delivery missing");

	return held;
}

function registerParkingTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("parks only through the current delivery and its enrolled destination", async () => {
		const topic = new Topic(uniqueTopic());
		const namespace = fixture.namespace;
		await fixture.deploy(topic.name, [
			{ name: "source", namespace },
			{ name: "sibling", namespace },
		]);
		const broker = await fixture.broker();
		const source = fixture.member(topic.name, "source").parking;
		const sibling = fixture.member(topic.name, "sibling").parking;
		const readSource = await fixture.watchDeadLetters(
			broker,
			topic.name,
			"source",
		);
		const readSibling = await fixture.watchDeadLetters(
			broker,
			topic.name,
			"sibling",
		);
		const stale = await abandonedDelivery(fixture, broker, topic, "source");
		const barrier = Promise.withResolvers<void>();
		try {
			const current = await heldDelivery(
				fixture,
				broker,
				topic,
				"source",
				barrier.promise,
			);
			await expect(
				stale.park(source, parkingFrame(stale, source)),
			).rejects.toMatchObject({
				name: "PublishOutcomeError",
				outcome: "refused",
			});
			await expect(stale.ack()).rejects.toMatchObject({
				name: "SettlementUnconfirmedError",
			});
			await expect(
				current.park(sibling, parkingFrame(current, sibling)),
			).rejects.toMatchObject({
				name: "PublishOutcomeError",
				outcome: "refused",
			});
			const frame = parkingFrame(current, source);
			await current.park(source, frame);
			await current.ack();
			barrier.resolve();
			await fixture.waitFor(async () => (await readSource()).length > 0);
			await fixture.quiet();
			expect((await readSource()).map((bytes) => Array.from(bytes))).toEqual([
				Array.from(frame),
			]);
			expect(await readSibling()).toEqual([]);
		} finally {
			barrier.resolve();
		}
	});
}

function registerDeliveryBoundaryTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("delivers nothing more once the running consumer is stopped", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "h" }]);
		const broker = await fixture.broker();
		const collector = new Collector();
		const running = await fixture.consume(
			broker,
			topic,
			"h",
			collector.deliver,
		);
		await broker.publish(topic, encode("before"));
		await fixture.waitFor(() => collector.messages.length >= 1);

		await running.stop();
		await broker.publish(topic, encode("after"));
		await fixture.quiet();

		expect(collector.bodies(), "delivery observed after stop").toEqual([
			"before",
		]);
	});

	it("does not deliver events published before a startFrom:new subscription", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.provision(topic.name, [{ name: "h", startFrom: "new" }]);
		const producer = await fixture.broker();
		await producer.publish(topic, encode("old"));
		await fixture.enroll();

		const broker = await fixture.broker();
		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver, {
			startFrom: "new",
		});
		await producer.publish(topic, encode("new"));
		await fixture.waitFor(() => collector.messages.length >= 1);

		await fixture.quiet();
		expect(
			collector.bodies(),
			"historical record during the quiet window",
		).toEqual(["new"]);
	});

	if (fixture.options.provisionSubscription) {
		it("retains events published after enrollment while a new subscriber is offline", async () => {
			const topic = new Topic(uniqueTopic());
			await fixture.provision(topic.name, [{ name: "h", startFrom: "new" }]);
			const producer = await fixture.broker();
			await producer.publish(topic, encode("historical"));
			await fixture.enroll();
			await producer.publish(topic, encode("while-offline"));

			const broker = await fixture.broker();
			const collector = new Collector();
			await fixture.consume(broker, topic, "h", collector.deliver);
			await producer.publish(topic, encode("after-attach"));
			await fixture.waitFor(() => collector.bodies().includes("after-attach"));
			await fixture.quiet();
			expect(
				collector.bodies().sort(),
				"enrollment boundary moved at attach",
			).toEqual(["after-attach", "while-offline"]);
		});
	}
}

export function registerStartFromTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("replays events published before a startFrom:beginning subscription", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.provision(topic.name, [
			{ name: "h", startFrom: "beginning" },
		]);
		const producer = await fixture.broker();
		await producer.publish(topic, encode("old"));
		await fixture.enroll();

		const broker = await fixture.broker();
		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver, {
			startFrom: "beginning",
		});
		await fixture.waitFor(() => collector.messages.length >= 1);

		expect(collector.bodies()).toEqual(["old"]);
	});
}

export function registerFlumeDeliveryTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	if (fixture.options.provisionTopology) {
		it("refuses a handler declared for a different generation before delivery", async () => {
			const topic = uniqueTopic();
			const input = { name: "worker", namespace: fixture.namespace };
			await fixture.deploy(topic, [input]);
			const stale = new TopologyManifest({
				generation: uniqueTopic("old"),
				topics: [{ name: topic, subscriptions: [input] }],
			});
			const handler = new RecordingHandler();
			const flume = fixture.flume(await fixture.broker());
			flume.on(stale.topics[0].subscriptions[0], handler);

			await expect(flume.start()).rejects.toMatchObject({
				reason: "manifest-mismatch",
			});
			expect(handler.events).toHaveLength(0);
		});
	}
	it("processes a published event exactly once", async () => {
		const topic = uniqueTopic();
		await fixture.deploy(topic, [
			{ name: "consume", namespace: fixture.namespace, maxAttempts: 3 },
		]);
		const broker = await fixture.broker();
		const handler = new RecordingHandler();
		const flume = fixture.flume(broker);
		flume.on(fixture.member(topic, "consume"), handler);
		await flume.start();

		await flume.emit(topic, new JsonRecord([["hello", "world"]]));
		await fixture.waitFor(() => handler.events.length >= 1);
		await fixture.quiet();

		expect(
			handler.payloads(),
			"unexpected delivery after successful processing",
		).toEqual([{ hello: "world" }]);
		expect(handler.events[0].deliveryCount).toBe(1);
	});
}
