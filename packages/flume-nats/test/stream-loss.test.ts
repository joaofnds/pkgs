import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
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

const LOSS_REASONS = [
	"consumer_deleted",
	"consumer_not_found",
	"stream_not_found",
];

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.concurrent(NatsStreamsBroker, () => {
	async function streamExists(harness: NatsHarness): Promise<boolean> {
		return harness.jsm.streams.info(LIVE_STREAM.name).then(
			() => true,
			() => false,
		);
	}

	async function consuming(
		broker: NatsStreamsBroker,
		name: string,
	): Promise<{ topic: Topic; durable: string; received: string[] }> {
		const topic = new Topic(uniqueTopic());
		const sub = new Subscription({
			topic,
			name,
			handler: { async handle() {} },
			retry: new RetryPolicy({ maxAttempts: 3 }),
			delivery: DeliveryMode.Competing,
		});
		const received: string[] = [];
		await broker.consume(sub, async (msg: DeliveredMessage) => {
			received.push(new TextDecoder().decode(msg.body));
			await msg.ack();
		});
		await broker.publish(topic, encode("before"));
		await waitFor(() => received.includes("before"));
		// a competing durable ignores the instance id
		return { topic, durable: competingAddress(sub).durable, received };
	}

	describe("when the stream is deleted mid-session", () => {
		it(
			"recreates the stream from the consumers and resumes every one",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-consumers", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const { jsm, js, probe } = harness;
				const broker = await harness.startBroker();
				const consumers = [
					await consuming(broker, "first"),
					await consuming(broker, "second"),
				];

				await jsm.streams.delete(LIVE_STREAM.name);

				await waitFor(() => streamExists(harness), {
					message: "the consumers should recreate the stream",
				});
				await Promise.all(
					consumers.map(({ topic }) =>
						js.publish(subjectFor(topic), encode("after")),
					),
				);
				await waitFor(
					() => consumers.every(({ received }) => received.includes("after")),
					{
						timeout: RESUME_TIMEOUT_MS,
						message: "every consumer should resume on the recreated stream",
					},
				);
				expect(
					probe.consumerStalledCalls.filter(({ reason }) =>
						LOSS_REASONS.includes(reason),
					),
				).toEqual(
					expect.arrayContaining(
						consumers.map(({ topic }) =>
							expect.objectContaining({
								subject: subjectFor(topic),
							}),
						),
					),
				);
				expect(probe.consumerStoppedCalls).toEqual([]);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);

		describe("by another client that recreates it during an outage", () => {
			it(
				"delivers what the recreated stream received before the consumer came back",
				async () => {
					await using harness = await NatsHarness.start("stream-loss-outage", {
						idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
					});
					const { jsm, js, probe } = harness;
					const proxy = await harness.proxy();
					const broker = await harness.startBroker({ servers: proxy.url });
					const { topic, received } = await consuming(broker, "returning");
					proxy.refuseNew();
					proxy.sever();
					await waitFor(() => probe.disconnectedCount > 0);

					await jsm.streams.delete(LIVE_STREAM.name);
					await ensureStream(jsm, LIVE_STREAM);
					await js.publish(subjectFor(topic), encode("during"));
					proxy.acceptNew();

					await waitFor(() => received.includes("during"), {
						timeout: OUTAGE_RESUME_TIMEOUT_MS,
						message: "the consumer should deliver from the recreated stream",
					});
				},
				OUTAGE_RESUME_TIMEOUT_MS + 20_000,
			);
		});

		it("recreates the stream from a publish", async () => {
			await using harness = await NatsHarness.start("stream-loss-publish");
			const { jsm } = harness;
			const broker = await harness.startBroker();
			const topic = new Topic(uniqueTopic());
			await broker.publish(topic, encode("before"));
			await jsm.streams.delete(LIVE_STREAM.name);

			await broker.publish(topic, encode("after"));

			expect((await jsm.streams.info(LIVE_STREAM.name)).state.messages).toBe(1);
		});
	});

	describe("when only the durable is deleted", () => {
		it(
			"leaves it deleted while the stream survives",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-durable", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const { jsm, probe } = harness;
				const broker = await harness.startBroker();
				const { durable } = await consuming(broker, "orphaned");

				await jsm.consumers.delete(LIVE_STREAM.name, durable);

				await waitFor(
					() =>
						probe.consumerStalledCalls.some(
							(stall) => stall.reason === "consumer_not_found",
						),
					{
						timeout: RESUME_TIMEOUT_MS,
						message: "the consumer should look its durable up again",
					},
				);
				await expect(
					jsm.consumers.info(LIVE_STREAM.name, durable),
				).rejects.toHaveProperty("code", JetStreamApiCodes.ConsumerNotFound);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);
	});
});
