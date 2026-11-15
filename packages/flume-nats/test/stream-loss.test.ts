import {
	DeliveredMessage,
	DeliveryMode,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { JetStreamApiCodes } from "@nats-io/jetstream";
import { describe, expect, it } from "vitest";
import { EXPIRES_MS, IDLE_HEARTBEAT_MS } from "../src/consume-options";
import { NatsStreamsBroker } from "../src/index";
import { ensureStream } from "../src/jetstream-topology";
import { durableFor, STREAM, subjectFor } from "../src/subject";
import { NatsHarness } from "./support/nats-harness";

// the running consume() re-reads its durable only after it has missed two
// heartbeats, then waits out its pending pull before pulling again
const RESUME_TIMEOUT_MS = 2 * IDLE_HEARTBEAT_MS + EXPIRES_MS;
// a consumer back from an outage first retries its durable after a failed
// lookup, then waits out the same resume
const OUTAGE_RESUME_TIMEOUT_MS = EXPIRES_MS + RESUME_TIMEOUT_MS;

const LOSS_REASONS = [
	"consumer_deleted",
	"consumer_not_found",
	"stream_not_found",
];

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.concurrent(NatsStreamsBroker, () => {
	async function streamExists(harness: NatsHarness): Promise<boolean> {
		return harness.jsm.streams.info(STREAM).then(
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
		return { topic, durable: durableFor(sub, ""), received };
	}

	describe("when the stream is deleted mid-session", () => {
		it(
			"recreates the stream from the consumers and resumes every one",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-consumers");
				const { jsm, js, probe } = harness;
				const broker = await harness.startBroker();
				const consumers = [
					await consuming(broker, "first"),
					await consuming(broker, "second"),
				];

				await jsm.streams.delete(STREAM);

				await waitFor(() => streamExists(harness), {
					message: "the consumers should recreate the stream",
				});
				await Promise.all(
					consumers.map(({ topic }) =>
						js.publish(subjectFor(topic.name), encode("after")),
					),
				);
				await waitFor(
					() => consumers.every(({ received }) => received.includes("after")),
					{
						timeout: RESUME_TIMEOUT_MS,
						message: "every consumer should resume on the recreated stream",
					},
				);
				expect(probe.consumerStalledCalls).toEqual(
					expect.arrayContaining(
						consumers.map(({ topic }) =>
							expect.objectContaining({
								subject: subjectFor(topic.name),
								reason: expect.toBeOneOf(LOSS_REASONS),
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
					await using harness = await NatsHarness.start("stream-loss-outage");
					const { jsm, js, probe } = harness;
					const proxy = await harness.proxy();
					const broker = await harness.startBroker({ servers: proxy.url });
					const { topic, received } = await consuming(broker, "returning");
					proxy.refuseNew();
					proxy.sever();
					await waitFor(() => probe.disconnectedCount > 0);

					await jsm.streams.delete(STREAM);
					await ensureStream(jsm);
					await js.publish(subjectFor(topic.name), encode("during"));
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
			await jsm.streams.delete(STREAM);

			await broker.publish(topic, encode("after"));

			expect((await jsm.streams.info(STREAM)).state.messages).toBe(1);
		});
	});

	describe("when only the durable is deleted", () => {
		it(
			"leaves it deleted while the stream survives",
			async () => {
				await using harness = await NatsHarness.start("stream-loss-durable");
				const { jsm, probe } = harness;
				const broker = await harness.startBroker();
				const { durable } = await consuming(broker, "orphaned");

				await jsm.consumers.delete(STREAM, durable);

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
					jsm.consumers.info(STREAM, durable),
				).rejects.toHaveProperty("code", JetStreamApiCodes.ConsumerNotFound);
			},
			RESUME_TIMEOUT_MS + 20_000,
		);
	});
});
