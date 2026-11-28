import { expect, it } from "bun:test";
import { Broker, JsonRecord, RetryPolicy, Topic } from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import { Collector } from "./collector";
import { ContractFixture, encode } from "./contract-fixture";
import { uniqueTopic } from "./wait";

export function registerDeliveryTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("delivers a freshly published message with deliveryCount 1", async () => {
		const broker = await fixture.broker();
		const topic = new Topic(uniqueTopic());
		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver);

		await broker.publish(topic, encode("hello"));

		await fixture.waitFor(() => collector.messages.length >= 1);
		expect(collector.messages[0].deliveryCount).toBe(1);
		expect(collector.bodies()).toEqual(["hello"]);
	});

	it("round-trips a non-UTF-8 payload without corruption", async () => {
		const broker = await fixture.broker();
		const topic = new Topic(uniqueTopic());
		const payload = new Uint8Array([0xff, 0xfe, 0x00, 0x01, 0xfd, 0x80]);
		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver);

		await broker.publish(topic, payload);

		await fixture.waitFor(() => collector.messages.length >= 1);
		expect(collector.messages[0].body).toEqual(payload);
	});

	it("delivers nothing more once the running consumer is stopped", async () => {
		const broker = await fixture.broker();
		const topic = new Topic(uniqueTopic());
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
		const broker = await fixture.broker();
		const topic = new Topic(uniqueTopic());
		await fixture.options.provision?.(topic);
		await broker.publish(topic, encode("old"));

		const collector = new Collector();
		await fixture.consume(broker, topic, "h", collector.deliver, {
			startFrom: "new",
		});
		await broker.publish(topic, encode("new"));
		await fixture.waitFor(() => collector.messages.length >= 1);

		await fixture.quiet();
		expect(
			collector.bodies(),
			"historical record during the quiet window",
		).toEqual(["new"]);
	});
}

export function registerStartFromTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("replays events published before a startFrom:beginning subscription", async () => {
		const broker = await fixture.broker();
		const topic = new Topic(uniqueTopic());
		await fixture.options.provision?.(topic);
		await broker.publish(topic, encode("old"));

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
	it("processes a published event exactly once", async () => {
		const broker = await fixture.broker();
		const topic = uniqueTopic();
		const handler = new RecordingHandler();
		const flume = fixture.flume(broker);
		flume.on(topic, "consume", handler, {
			retry: new RetryPolicy({ maxAttempts: 3 }),
		});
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
