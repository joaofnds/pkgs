import { describe, expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryMode,
	Flume,
	JsonCodec,
	PublishOutcomeError,
	RetryPolicy,
	RunningConsumer,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { NodeConnectionOptions } from "@nats-io/transport-node";
import { NatsStreamsBroker } from "../src/index";
import { addressFor, subjectFor } from "../src/nats-address";
import { competingAddress } from "../src/test-support/addresses";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import {
	NATS_URL,
	NatsHarness,
	RECOVERY_IDLE_HEARTBEAT_MS,
} from "./support/nats-harness";

const RECONNECT_BUDGET: NodeConnectionOptions = {
	maxReconnectAttempts: 2,
	reconnectTimeWait: 250,
	reconnectJitter: 1,
};
const OUTAGE_STALL_TIMEOUT_MS = 5_000;
const OUTAGE_RESUME_TIMEOUT_MS = 10_000;
const LONG_OUTAGE_MS = 30_000;
const TIMER_SLACK_MS = 1_000;

function subscription(topic: string, name: string): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: { async handle() {} },
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

class Deliveries {
	readonly messages: DeliveredMessage[] = [];

	deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		await msg.ack();
	};

	received(text: string): boolean {
		const body = encode(text);
		return this.messages.some(
			(msg) => Buffer.compare(Buffer.from(msg.body), Buffer.from(body)) === 0,
		);
	}
}

describe.concurrent("connection loss", () => {
	async function consuming(
		broker: NatsStreamsBroker,
		sub: Subscription,
	): Promise<{ deliveries: Deliveries; handle: RunningConsumer }> {
		const deliveries = new Deliveries();
		const handle = await broker.consume(sub, deliveries.deliver);
		await broker.publish(sub.topic, encode("before"));
		await waitFor(() => deliveries.messages.length === 1, {
			message: "the consumer should be delivering before the connection is cut",
		});
		return { deliveries, handle };
	}

	function spendReconnectBudget(proxy: FaultProxy): void {
		proxy.refuseNew();
		proxy.sever();
	}

	describe("with the default reconnect options", () => {
		it(
			"reports the consumer stalled after two heartbeat intervals and resumes",
			async () => {
				await using harness = await NatsHarness.start("shared", {
					idleHeartbeat: RECOVERY_IDLE_HEARTBEAT_MS,
				});
				const proxy = await harness.proxy();
				const { probe } = harness;
				const sub = subscription(uniqueTopic(), "outage");
				await harness.provision({ subscriptions: [sub] });
				const broker = await harness.startBroker({ servers: proxy.url });

				const { deliveries, handle } = await consuming(broker, sub);
				const cutAt = Date.now();

				spendReconnectBudget(proxy);
				await waitFor(() => probe.consumerStalledCalls.length > 0, {
					timeout: OUTAGE_STALL_TIMEOUT_MS,
					message: "an outage past the stall bound should be reported",
				});
				const outageMs = Date.now() - cutAt;
				expect(handle.lifetime.state.status).toBe("stalled");
				proxy.acceptNew();
				await waitFor(() => probe.reconnectedCount > 0, {
					timeout: 10_000,
					message: "the connection should come back once the server does",
				});
				await broker.publish(sub.topic, encode("after"));
				await waitFor(() => deliveries.received("after"), {
					timeout: OUTAGE_RESUME_TIMEOUT_MS,
					message: "the consumer should resume after the outage",
				});

				expect(handle.lifetime.state.status).toBe("running");
				expect(outageMs).toBeGreaterThanOrEqual(2 * RECOVERY_IDLE_HEARTBEAT_MS);
				expect(probe.consumerStalledCalls[0]).toEqual({
					subject: subjectFor(sub.topic),
					durable: competingAddress(sub).durable,
					reason: "connection_lost",
					occurrences: 1,
					consecutive: undefined,
				});
				expect(probe.consumerStoppedCalls).toEqual([]);
			},
			OUTAGE_STALL_TIMEOUT_MS + OUTAGE_RESUME_TIMEOUT_MS + 5_000,
		);

		describe("during an outage", () => {
			function flumeOn(
				broker: NatsStreamsBroker,
				dispatches: FakeProbe,
			): Flume {
				return new Flume({
					namespace: "outage",
					broker,
					codec: new JsonCodec(),
					clock: new SystemClock(),
					probe: dispatches,
				});
			}

			async function cut(
				proxy: FaultProxy,
				probe: RecordingBrokerProbe,
			): Promise<number> {
				spendReconnectBudget(proxy);
				await waitFor(() => probe.disconnectedCount > 0, {
					message: "the client should notice the cut before the emit",
				});
				return Date.now();
			}

			it("refuses an emit before a disconnected client queues it", async () => {
				await using harness = await NatsHarness.start();
				const proxy = await harness.proxy();
				const topic = uniqueTopic();
				await harness.provision({ topics: [new Topic(topic)] });
				const dispatches = new FakeProbe();
				const flume = flumeOn(
					await harness.startBroker({ servers: proxy.url }),
					dispatches,
				);
				await flume.emit(topic, "before");
				const emittedAt = await cut(proxy, harness.probe);

				await expect(flume.emit(topic, "during")).rejects.toMatchObject({
					outcome: "refused",
				});

				expect(Date.now() - emittedAt).toBeLessThan(TIMER_SLACK_MS);
				expect(dispatches.dispatchFailedCalls).toEqual([
					{
						topic: { name: topic },
						error: {
							name: PublishOutcomeError.name,
							message: expect.any(String),
						},
					},
				]);
				proxy.acceptNew();
				await waitFor(() => harness.probe.reconnectedCount > 0, {
					timeout: OUTAGE_RESUME_TIMEOUT_MS,
				});
				await flume.emit(topic, "after");
				const subject = subjectFor(new Topic(topic));
				const { state } = await harness.jsm.streams.info(
					addressFor(new Topic(topic), harness.generation).stream.name,
					{
						subjects_filter: subject,
					},
				);
				expect(state.subjects?.[subject]).toBe(2);
			});

			it("refuses a disconnected broker’s first emit before setup", async () => {
				await using harness = await NatsHarness.start();
				const proxy = await harness.proxy();
				const topic = uniqueTopic();
				await harness.provision({ topics: [new Topic(topic)] });
				const flume = flumeOn(
					await harness.startBroker({ servers: proxy.url }),
					new FakeProbe(),
				);

				const emittedAt = await cut(proxy, harness.probe);

				await expect(flume.emit(topic, "first")).rejects.toMatchObject({
					outcome: "refused",
				});

				expect(Date.now() - emittedAt).toBeLessThan(TIMER_SLACK_MS);

				proxy.acceptNew();
				await waitFor(() => harness.probe.reconnectedCount > 0, {
					timeout: OUTAGE_RESUME_TIMEOUT_MS,
				});
				await flume.emit(topic, "after");
				const subject = subjectFor(new Topic(topic));
				const { state } = await harness.jsm.streams.info(
					addressFor(new Topic(topic), harness.generation).stream.name,
					{
						subjects_filter: subject,
					},
				);
				expect(state.subjects?.[subject]).toBe(1);
			});

			it(
				"resumes the consumer and a later emit after a thirty second outage",
				async () => {
					await using harness = await NatsHarness.start();
					const proxy = await harness.proxy();
					const sub = subscription(uniqueTopic(), "long-outage");
					await harness.provision({ subscriptions: [sub] });
					const broker = await harness.startBroker({ servers: proxy.url });
					const flume = flumeOn(broker, new FakeProbe());
					const { deliveries, handle } = await consuming(broker, sub);
					const cutAt = await cut(proxy, harness.probe);

					await Bun.sleep(LONG_OUTAGE_MS - (Date.now() - cutAt));
					proxy.acceptNew();
					await waitFor(() => harness.probe.reconnectedCount > 0, {
						timeout: OUTAGE_RESUME_TIMEOUT_MS,
					});
					await flume.emit(sub.topic.name, "emitted");
					await broker.publish(sub.topic, encode("after"));
					await waitFor(() => deliveries.received("after"), {
						timeout: OUTAGE_RESUME_TIMEOUT_MS,
					});

					expect(harness.probe.consumerStoppedCalls).toEqual([]);
					expect(handle.lifetime.state.status).toBe("running");
					const subject = subjectFor(sub.topic);
					const { state } = await harness.jsm.streams.info(
						addressFor(sub.topic, harness.generation).stream.name,
						{ subjects_filter: subject },
					);
					expect(state.subjects?.[subject]).toBe(3);
				},
				LONG_OUTAGE_MS + 2 * OUTAGE_RESUME_TIMEOUT_MS + 10_000,
			);
		});
	});

	describe("when the reconnect budget runs out", () => {
		it("reports the consumer stopped with the close cause", async () => {
			await using harness = await NatsHarness.start();
			const proxy = await harness.proxy();
			const { probe } = harness;
			const sub = subscription(uniqueTopic(), "n2");
			await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker({
				servers: proxy.url,
				...RECONNECT_BUDGET,
			});

			await consuming(broker, sub);

			spendReconnectBudget(proxy);

			await waitFor(() => probe.consumerStoppedCalls.length > 0, {
				timeout: 10_000,
				message: "a consumer ended by its connection should be reported",
			});
			expect(probe.consumerStoppedCalls).toEqual([
				{
					subject: subjectFor(sub.topic),
					durable: competingAddress(sub).durable,
					error: expect.objectContaining({ name: "ConnectionError" }),
				},
			]);
		});

		it("rejects a later emit at once with the connection-closed error", async () => {
			await using harness = await NatsHarness.start();
			const proxy = await harness.proxy();
			const { probe } = harness;
			const sub = subscription(uniqueTopic(), "closed");
			await harness.provision({ subscriptions: [sub] });
			const broker = await harness.startBroker({
				servers: proxy.url,
				...RECONNECT_BUDGET,
			});

			await consuming(broker, sub);
			spendReconnectBudget(proxy);
			await waitFor(() => probe.consumerStoppedCalls.length > 0, {
				timeout: 10_000,
				message: "the budget should run out and close the connection",
			});
			const emittedAt = Date.now();

			await expect(
				broker.publish(sub.topic, encode("after")),
			).rejects.toMatchObject({ outcome: "refused" });

			expect(Date.now() - emittedAt).toBeLessThan(TIMER_SLACK_MS);
		});

		it("leaves a broker connected straight to the server delivering", async () => {
			await using harness = await NatsHarness.start();
			const proxy = await harness.proxy();
			const { probe } = harness;
			const cutSub = subscription(uniqueTopic(), "cut");
			const sub = subscription(uniqueTopic(), "direct");
			await harness.provision({ subscriptions: [cutSub, sub] });
			const cut = await harness.startBroker({
				servers: proxy.url,
				...RECONNECT_BUDGET,
			});
			await consuming(cut, cutSub);
			const directProbe = new RecordingBrokerProbe();
			const direct = await harness.startBroker(
				{ servers: NATS_URL, ...RECONNECT_BUDGET },
				directProbe,
			);

			const { deliveries } = await consuming(direct, sub);
			spendReconnectBudget(proxy);
			await waitFor(() => probe.consumerStoppedCalls.length > 0, {
				timeout: 10_000,
				message: "the cut broker should spend its reconnect budget",
			});

			await direct.publish(sub.topic, encode("after"));

			await waitFor(() => deliveries.messages.length === 2, {
				message: "the direct broker should still deliver after the cut",
			});
			expect(directProbe.disconnectedCount).toBe(0);
		});
	});
});
