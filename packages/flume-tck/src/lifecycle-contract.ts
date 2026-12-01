import { expect, it } from "bun:test";
import {
	Broker,
	ConsumerOutcome,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Worker,
} from "@joaofnds/flume";
import { FakeProbe, RecordingHandler } from "@joaofnds/flume/testing";
import { ContractFixture } from "./contract-fixture";
import { uniqueTopic, waitForResult } from "./wait";

export function registerLifecycleTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	registerWorkerLifecycleTests(fixture);
	registerConsumerLifecycleTests(fixture);
}

function registerWorkerLifecycleTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("settles successive deliveries across worker lifetimes on one broker", async () => {
		const topic = uniqueTopic();
		await fixture.deploy(topic, [
			{ name: "jobs", namespace: fixture.namespace },
		]);
		const member = fixture.member(topic, "jobs");
		const broker = await fixture.broker();
		const firstProbe = new FakeProbe();
		const firstHandler = new RecordingHandler();
		const first = new Worker(
			broker,
			new JsonCodec(),
			new SystemClock(),
			firstProbe,
		);
		first.register(
			new Subscription({
				...member,
				retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
				handler: firstHandler,
			}),
		);
		const secondProbe = new FakeProbe();
		const secondHandler = new RecordingHandler();
		const second = fixture.flume(broker, secondProbe);
		second.on(member, secondHandler);

		try {
			await first.start();
			await second.emit(topic, "first");
			await fixture.waitFor(() => firstProbe.processedCalls.length >= 1);
		} finally {
			await first.stop();
		}
		expect(await waitForResult(first.ended, "first worker stop")).toEqual({
			status: "stopped",
		});
		await second.start();
		try {
			await second.emit(topic, "second");
			await fixture.waitFor(
				() => secondProbe.processedCalls.length >= 1,
				"successor did not settle its delivery",
			);
			await fixture.quiet();
		} finally {
			await second.stop();
		}

		expect(await waitForResult(second.ended, "successor stop")).toEqual({
			status: "stopped",
		});
		expect(firstHandler.payloads()).toEqual(["first"]);
		expect(secondHandler.payloads()).toEqual(["second"]);
	});
}

function registerConsumerLifecycleTests<B extends Broker>(
	fixture: ContractFixture<B>,
): void {
	it("notifies only attached observers when a native consumer stops", async () => {
		const topic = uniqueTopic();
		await fixture.deploy(topic, [{ name: "jobs" }]);
		const broker = await fixture.broker();
		const consumer = await fixture.consume(
			broker,
			fixture.member(topic, "jobs").topic,
			"jobs",
			async (msg) => msg.ack(),
		);
		const detached: ConsumerOutcome[] = [];
		const attached: ConsumerOutcome[] = [];
		const detach = consumer.lifetime.observeTerminal((outcome) => {
			detached.push(outcome);
		});
		consumer.lifetime.observeTerminal((outcome) => {
			attached.push(outcome);
		});

		detach();
		await consumer.stop();

		expect(
			await waitForResult(consumer.lifetime.terminal, "consumer stop"),
		).toEqual({ status: "stopped" });
		await fixture.quiet();
		expect(attached).toEqual([{ status: "stopped" }]);
		expect(detached).toEqual([]);
	});
}

/** Run after an adapter fixture interrupts an established producer connection. */
export async function expectTerminalProducer(
	broker: Broker,
	topic: string,
): Promise<void> {
	const terminal = await waitForResult(
		broker.lifetime.terminal,
		"producer connection exhaustion",
	);
	expect(terminal).toMatchObject({
		status: "terminal",
		scope: "connection",
		reason: "exhausted",
	});
	const producer = new Flume({
		broker,
		namespace: "producer",
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe: new FakeProbe(),
	});
	try {
		await expect(producer.start()).rejects.toMatchObject({
			name: "WorkerEndedError",
			outcome: { ...terminal, affected: [] },
		});
		expect(
			await waitForResult(producer.ended, "producer terminal outcome"),
		).toMatchObject({
			...terminal,
			affected: [],
			cleanupErrors: [],
		});
		await expect(producer.emit(topic, "after")).rejects.toMatchObject({
			name: "PublishOutcomeError",
			outcome: "refused",
		});
	} finally {
		await producer.stop();
	}
}
