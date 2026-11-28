import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { NatsStreamsBroker } from "../src/index";
import { ensureStream } from "../src/jetstream-topology";
import { subjectFor } from "../src/nats-address";
import { competingAddress, LIVE_STREAM } from "../src/test-support/addresses";
import {
	NatsHarness,
	RECOVERY_IDLE_HEARTBEAT_MS,
} from "./support/nats-harness";

const RESUME_TIMEOUT_MS = 10_000;
const OUTAGE_RESUME_TIMEOUT_MS = 15_000;

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.concurrent(NatsStreamsBroker, () => {
	async function consuming(
		broker: NatsStreamsBroker,
		name: string,
	): Promise<{
		topic: Topic;
		durable: string;
		received: string[];
		handle: RunningConsumer;
	}> {
		const topic = new Topic(uniqueTopic());
		const sub = new Subscription({
			topic,
			name,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
		});
		const received: string[] = [];
		const handle = await broker.consume(sub, async (msg: DeliveredMessage) => {
			received.push(new TextDecoder().decode(msg.body));
			await msg.ack();
		});
		await broker.publish(topic, encode("before"));
		await waitFor(() => received.includes("before"));
		// a competing durable ignores the instance id
		return { topic, durable: competingAddress(sub).durable, received, handle };
	}

	describe("when the stream is deleted mid-session", () => {
		it(
			"ends each affected subscription and preserves evidence of the missing stream",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-consumers", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const broker = await harness.startBroker();
				const first = await consuming(broker, "first");
				const second = await consuming(broker, "second");

				await harness.jsm.streams.delete(LIVE_STREAM.name);

				const outcomes = await Promise.all([
					first.handle.lifetime.terminal,
					second.handle.lifetime.terminal,
				]);
				expect(outcomes).toEqual([
					expect.objectContaining({ reason: "missing-topology" }),
					expect.objectContaining({ reason: "missing-topology" }),
				]);
				await expect(
					harness.jsm.streams.info(LIVE_STREAM.name),
				).rejects.toHaveProperty("code", JetStreamApiCodes.StreamNotFound);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);

		describe("by another client that recreates it during an outage", () => {
			it(
				"ends the old subscription after reconnect to a stream with no durable position",
				async () => {
					await using harness = await NatsHarness.start("stream-loss-outage", {
						idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
					});
					const { jsm, js, probe } = harness;
					const proxy = await harness.proxy();
					const broker = await harness.startBroker({ servers: proxy.url });
					const { topic, received, handle } = await consuming(
						broker,
						"returning",
					);
					proxy.refuseNew();
					proxy.sever();
					await waitFor(() => probe.disconnectedCount > 0);

					await jsm.streams.delete(LIVE_STREAM.name);
					await ensureStream(jsm, LIVE_STREAM);
					await js.publish(subjectFor(topic), encode("during"));
					proxy.acceptNew();

					expect(await handle.lifetime.terminal).toMatchObject({
						status: "terminal",
						reason: "missing-topology",
					});
					expect(received).toEqual(["before"]);
				},
				OUTAGE_RESUME_TIMEOUT_MS + 20_000,
			);
		});

		it("rejects a publish to a deleted stream and leaves it missing", async () => {
			await using harness = await NatsHarness.start("stream-loss-publish");
			const { jsm } = harness;
			const broker = await harness.startBroker();
			const topic = new Topic(uniqueTopic());
			await broker.publish(topic, encode("before"));
			await jsm.streams.delete(LIVE_STREAM.name);

			await expect(
				broker.publish(topic, encode("after")),
			).rejects.toMatchObject({ outcome: "rejected" });

			await expect(jsm.streams.info(LIVE_STREAM.name)).rejects.toMatchObject({
				code: JetStreamApiCodes.StreamNotFound,
			});
		});
	});

	describe("when only the durable is deleted", () => {
		it(
			"leaves it deleted while the stream survives",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-durable", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const { jsm } = harness;
				const broker = await harness.startBroker();
				const { durable, handle } = await consuming(broker, "orphaned");
				const sibling = await consuming(broker, "survivor");

				await jsm.consumers.delete(LIVE_STREAM.name, durable);

				expect(await handle.lifetime.terminal).toMatchObject({
					status: "terminal",
					scope: "subscription",
					reason: "missing-topology",
				});
				await broker.publish(sibling.topic, encode("after"));
				await waitFor(() => sibling.received.includes("after"));
				expect(sibling.handle.lifetime.state.status).toBe("running");
				await expect(
					jsm.consumers.info(LIVE_STREAM.name, durable),
				).rejects.toHaveProperty("code", JetStreamApiCodes.ConsumerNotFound);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);
	});
});
