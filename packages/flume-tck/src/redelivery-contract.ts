import { expect, it } from "bun:test";
import {
	Broker,
	DeadLetter,
	DeliveredMessage,
	Envelope,
	JsonRecord,
	Topic,
} from "@joaofnds/flume";
import { RecordingHandler } from "@joaofnds/flume/testing";
import type { BrokerContractOptions } from "./broker-contract";
import { Collector } from "./collector";
import { ContractFixture, encode } from "./contract-fixture";
import { uniqueTopic } from "./wait";

function expectRetry(
	first: DeliveredMessage,
	second: DeliveredMessage,
	body: string,
): void {
	const records = [first, second].map((message) => ({
		id: message.id,
		body: new TextDecoder().decode(message.body),
		deliveryCount: message.deliveryCount,
	}));

	expect(records).toEqual([
		{ id: first.id, body, deliveryCount: 1 },
		{ id: first.id, body, deliveryCount: 2 },
	]);
}

export function registerRedeliveryTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("redelivers a nacked message with an incremented delivery count", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "h" }]);
		const broker = await fixture.broker();
		const collector = new Collector();
		collector.mode = "nack";
		await fixture.consume(broker, topic, "h", collector.deliver);

		await broker.publish(topic, encode("retry-me"));

		await fixture.waitFor(
			() => collector.messages.length >= 2,
			"a nacked message should be redelivered",
		);
		expectRetry(collector.messages[0], collector.messages[1], "retry-me");
	});

	it("redelivers an unsettled message to a surviving consumer", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "shared" }]);
		const first = await fixture.broker({ consumerName: "tck-abandon-a" });
		const second = await fixture.broker({ consumerName: "tck-abandon-b" });
		const abandoned = new Collector();
		abandoned.mode = "abandon";
		const running = await fixture.consume(
			first,
			topic,
			"shared",
			abandoned.deliver,
		);
		await first.publish(topic, encode("abandon"));
		await fixture.waitFor(
			() => abandoned.messages.length >= 1,
			"initial consumer did not receive the event",
		);

		await running.stop();
		const survivor = new Collector();
		await fixture.consume(second, topic, "shared", survivor.deliver);

		await fixture.waitFor(
			() => survivor.messages.length >= 1,
			"surviving consumer did not receive the unsettled message",
		);
		expectRetry(abandoned.messages[0], survivor.messages[0], "abandon");
	});

	it("redelivers after a delivery callback rejects", async () => {
		const topic = new Topic(uniqueTopic());
		await fixture.deploy(topic.name, [{ name: "h" }]);
		const broker = await fixture.broker();
		const seen: DeliveredMessage[] = [];
		await fixture.consume(broker, topic, "h", async (message) => {
			seen.push(message);
			if (seen.length === 1) throw new Error("intended delivery rejection");
			await message.ack();
		});

		await broker.publish(topic, encode("reject-once"));

		await fixture.waitFor(
			() => seen.length >= 2,
			"rejected delivery was not retried",
		);
		expectRetry(seen[0], seen[1], "reject-once");
	});
}

export function registerDeadLetterTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	registerDeadLetterAttemptTests(fixture);
	registerDeadLetterIsolationTests(fixture);
}

function registerDeadLetterAttemptTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it.each([1, 2])(
		"dead-letters after exactly %i failing handler attempts",
		async (maxAttempts) => {
			const topic = uniqueTopic();
			await fixture.deploy(topic, [
				{ name: "flaky", namespace: fixture.namespace, maxAttempts },
			]);
			const broker = await fixture.broker();
			const handler = new RecordingHandler();
			handler.shouldFail = true;
			const flume = fixture.flume(broker);
			flume.on(fixture.member(topic, "flaky"), handler);
			await flume.start();
			const dead = await fixture.watchDeadLetters(broker, topic, "flaky");

			await flume.emit(topic, new JsonRecord([["n", maxAttempts]]), {
				id: "request:42",
			});

			await fixture.waitFor(
				async () => (await dead()).length >= 1,
				"an exhausted handler should dead-letter",
			);
			expect(handler.events).toHaveLength(maxAttempts);
			const parked = DeadLetter.parse((await dead())[0]);
			const identity = Envelope.parse(parked.body).id;
			expect(identity.producer).toBe(fixture.namespace);
			expect(identity.value).toBe("request:42");
			expect(handler.events.map((event) => event.id)).toEqual(
				Array(maxAttempts).fill(identity.key()),
			);
			expect(parked.originalId).toBe(identity.key());
		},
	);
}

function registerDeadLetterIsolationTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("dead-letters a failing handler without affecting an independent handler on the same topic", async () => {
		const topic = uniqueTopic();
		await fixture.deploy(
			topic,
			["healthy", "failing"].map((name) => ({
				name,
				namespace: fixture.namespace,
				maxAttempts: 1,
			})),
		);
		const broker = await fixture.broker();
		const healthy = new RecordingHandler();
		const failing = new RecordingHandler();
		failing.shouldFail = true;
		const flume = fixture.flume(broker);
		flume.on(fixture.member(topic, "healthy"), healthy);
		flume.on(fixture.member(topic, "failing"), failing);
		await flume.start();
		const failingDead = await fixture.watchDeadLetters(
			broker,
			topic,
			"failing",
		);
		const healthyDead = await fixture.watchDeadLetters(
			broker,
			topic,
			"healthy",
		);

		await flume.emit(topic, new JsonRecord([["shared", true]]));
		await fixture.waitFor(
			async () =>
				healthy.events.length >= 1 && (await failingDead()).length >= 1,
		);
		await fixture.quiet();

		expect(healthy.payloads()).toEqual([{ shared: true }]);
		expect(failing.payloads()).toEqual([{ shared: true }]);
		expect(await failingDead()).toHaveLength(1);
		expect(await healthyDead()).toHaveLength(0);
	});
}

export function registerRedriveTests<B extends Broker>(
	fixture: ContractFixture<B>,
	redrive: NonNullable<BrokerContractOptions<B>["redrive"]>,
): void {
	it("reports zero on an empty registered parking stream", async () => {
		const topic = uniqueTopic();
		await fixture.deploy(topic, [
			{ name: "flaky", namespace: fixture.namespace },
		]);
		const result = await redrive(
			fixture.requireManifest(),
			fixture.parkingTopic(topic, "flaky"),
		);

		expect(result).toEqual({ redriven: 0, skipped: 0 });
	});

	if (fixture.options.capabilities.redelivery) {
		it("re-publishes a dead-lettered message so the handler reprocesses it", async () => {
			const topic = uniqueTopic();
			await fixture.deploy(topic, [
				{ name: "flaky", namespace: fixture.namespace, maxAttempts: 1 },
				{ name: "audit", namespace: fixture.namespace },
			]);
			const broker = await fixture.broker();
			const handler = new RecordingHandler();
			handler.shouldFail = true;
			const flume = fixture.flume(broker);
			flume.on(fixture.member(topic, "flaky"), handler);
			const audit = new RecordingHandler();
			flume.on(fixture.member(topic, "audit"), audit);
			await flume.start();
			const dead = await fixture.watchDeadLetters(broker, topic, "flaky");
			await flume.emit(topic, new JsonRecord([["n", 1]]));
			await fixture.waitFor(async () => (await dead()).length >= 1);
			expect(handler.events).toHaveLength(1);
			handler.shouldFail = false;

			const result = await redrive(
				fixture.requireManifest(),
				fixture.parkingTopic(topic, "flaky"),
			);
			await fixture.waitFor(
				() => handler.events.length >= 2,
				"the handler should reprocess the redriven message",
			);

			expect(result).toEqual({ redriven: 1, skipped: 0 });
			expect(handler.payloads()).toEqual([{ n: 1 }, { n: 1 }]);
			expect(handler.events[1].id).toBe(handler.events[0].id);
			await fixture.quiet();
			expect(audit.events.map((event) => event.id)).toEqual([
				handler.events[0].id,
			]);
		});
	}
}
