import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsBrokerOptions, NatsStreamsBroker } from "../src/index";
import { durableAddressFor } from "../src/nats-address";
import { NatsHarness } from "./support/nats-harness";

const INSTANCE = "node-a";
const SKIPPED = ["skipped-1", "skipped-2", "skipped-3"];
const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function provisionBroadcast(harness: NatsHarness) {
	const sub = new Subscription({
		topic: new Topic(uniqueTopic()),
		name: "audit",
		delivery: DeliveryMode.Broadcast,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 1 }),
		startFrom: "beginning",
	});
	await harness.provision({ subscriptions: [{ sub, instanceId: INSTANCE }] });
	const { stream, durable } = durableAddressFor(
		sub,
		harness.generation,
		INSTANCE,
	);
	return { sub, stream: stream.name, durable };
}

function startBroker(
	harness: NatsHarness,
	nats: NodeConnectionOptions = {},
	options: Pick<NatsBrokerOptions, "managedReplacement"> = {},
) {
	return harness.startBroker(nats, harness.probe, {
		instanceId: INSTANCE,
		concurrency: 1,
		...options,
	});
}

async function startMember(
	harness: NatsHarness,
	sub: Subscription,
	nats: NodeConnectionOptions = {},
	options: Pick<NatsBrokerOptions, "managedReplacement"> = {},
) {
	return consume(await startBroker(harness, nats, options), sub);
}

async function consume(broker: NatsStreamsBroker, sub: Subscription) {
	const handled: string[] = [];
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const consumer = await broker.consume(sub, async (message) => {
		await message.ack();
		handled.push(decoder.decode(message.body));
		if (handled.length > 1) return;

		entered.resolve();
		await released.promise;
	});
	return {
		broker,
		consumer,
		handled,
		holding: entered.promise,
		release: () => released.resolve(),
	};
}

async function publish(
	broker: NatsStreamsBroker,
	sub: Subscription,
	...bodies: string[]
) {
	for (const body of bodies)
		await broker.publish(sub.topic, encoder.encode(body));
}

describe("broadcast delivery gaps", () => {
	it("reports the events purged while a member held its only slot", async () => {
		await using harness = await NatsHarness.start();
		const { sub, stream, durable } = await provisionBroadcast(harness);
		const member = await startMember(harness, sub);
		await publish(member.broker, sub, "seen");
		await member.holding;
		await publish(member.broker, sub, ...SKIPPED);
		await harness.jsm.streams.purge(stream, { seq: 5 });
		await publish(member.broker, sub, "after");

		member.release();

		await waitFor(
			() =>
				member.handled.length === 2 && harness.probe.deliveryGaps.length > 0,
		);
		expect(member.handled).toEqual(["seen", "after"]);
		expect(harness.probe.deliveryGaps).toEqual([
			{ stream, durable, after: 1, through: 5, missed: 3 },
		]);
	});

	it("reports nothing when the held events stay in the stream", async () => {
		await using harness = await NatsHarness.start();
		const { sub } = await provisionBroadcast(harness);
		const member = await startMember(harness, sub);
		await publish(member.broker, sub, "seen");
		await member.holding;
		await publish(member.broker, sub, ...SKIPPED, "after");

		member.release();

		await waitFor(() => member.handled.length === 5);
		await member.consumer.stop();
		expect(member.handled).toEqual(["seen", ...SKIPPED, "after"]);
		expect(harness.probe.deliveryGaps).toEqual([]);
	});

	it("starts counting from the durable's delivered position at bind", async () => {
		await using harness = await NatsHarness.start();
		const { sub, stream } = await provisionBroadcast(harness);
		const broker = await startBroker(harness);
		await publish(broker, sub, ...SKIPPED);
		await harness.jsm.streams.purge(stream, { seq: 4 });
		const member = await consume(broker, sub);
		member.release();

		await publish(broker, sub, "next");

		await waitFor(() => member.handled.length === 1);
		await member.consumer.stop();
		expect(member.handled).toEqual(["next"]);
		expect(harness.probe.deliveryGaps).toEqual([]);
	});

	it("keeps counting from the last delivery across a managed replacement", async () => {
		await using harness = await NatsHarness.start();
		const { sub, stream, durable } = await provisionBroadcast(harness);
		const proxy = await harness.proxy();
		const member = await startMember(
			harness,
			sub,
			{ servers: proxy.url, reconnect: false },
			{ managedReplacement: { initialMs: 400 } },
		);
		await publish(member.broker, sub, "seen");
		await member.holding;
		await publish(member.broker, sub, ...SKIPPED);
		proxy.sever();
		await harness.jsm.streams.purge(stream, { seq: 5 });
		member.release();
		await waitFor(() => harness.probe.reconnectedCount === 1);

		await publish(member.broker, sub, "after");

		await waitFor(
			() =>
				member.handled.length === 2 && harness.probe.deliveryGaps.length > 0,
		);
		expect(member.handled).toEqual(["seen", "after"]);
		expect(harness.probe.deliveryGaps).toEqual([
			{ stream, durable, after: 1, through: 5, missed: 3 },
		]);
	});

	describe("when the member stops", () => {
		it("reports the events purged after its last delivery", async () => {
			await using harness = await NatsHarness.start();
			const { sub, stream, durable } = await provisionBroadcast(harness);
			const member = await startMember(harness, sub);
			await publish(member.broker, sub, "seen");
			await member.holding;
			await publish(member.broker, sub, ...SKIPPED);
			await harness.jsm.streams.purge(stream, { seq: 5 });
			member.release();

			await member.consumer.stop();

			expect(member.handled).toEqual(["seen"]);
			expect(harness.probe.deliveryGaps).toEqual([
				{ stream, durable, after: 1, through: 5, missed: 3 },
			]);
		});

		it("reports nothing for unread events still in the stream", async () => {
			await using harness = await NatsHarness.start();
			const { sub } = await provisionBroadcast(harness);
			const member = await startMember(harness, sub);
			await publish(member.broker, sub, "seen");
			await member.holding;
			await publish(member.broker, sub, ...SKIPPED);

			const stopping = member.consumer.stop();
			member.release();
			await stopping;

			expect(member.handled).toEqual(["seen"]);
			expect(harness.probe.deliveryGaps).toEqual([]);
		});
	});
});
