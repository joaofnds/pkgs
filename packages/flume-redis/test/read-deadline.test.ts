import { describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DeliveredMessage,
	DeliveryMode,
	EventHandler,
	FailureObservation,
	ManagedReplacementOptions,
	RetryPolicy,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, REDIS_URL } from "./support/harness";

const NOOP_HANDLER: EventHandler = { async handle() {} };
const CASE_TIMEOUT = 30_000;
const STALL_TIMEOUT = 20_000;

function subscription(topic: string, name: string): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: NOOP_HANDLER,
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: DeliveryMode.Competing,
	});
}

class Deliveries {
	readonly messages: DeliveredMessage[] = [];
	mode: "ack" | "nack" = "ack";

	deliver = async (msg: DeliveredMessage): Promise<void> => {
		this.messages.push(msg);
		if (this.mode === "ack") await msg.ack();
		else await msg.nack();
	};
}

class ReadDeadlineProbe extends RecordingBrokerProbe {
	private original?: FailureObservation;

	readonly recovery: ManagedReplacementOptions = {
		attemptTimeoutMs: 250,
		backoff: ({ attempt, failure }) => {
			if (attempt === 1) this.original = failure;
			return undefined;
		},
	};

	async waitForStall(operation: string): Promise<void> {
		await waitFor(() => this.consumerStalledCalls.length > 0, {
			timeout: STALL_TIMEOUT,
			message: `Expected a stalled reader on ${operation}`,
		});
		expect(this.original).toMatchObject({
			name: "ReadDeadlineError",
			message: expect.stringContaining(operation),
		});
		expect(this.consumerStalledCalls[0]).toMatchObject({
			consecutive: 2,
			error: {
				name: "ReplacementError",
				message: expect.stringContaining("attempt-timeout"),
			},
		});
	}
}

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

describe.concurrent("read deadline", () => {
	async function publish(harness: BrokerHarness, topic: string): Promise<void> {
		await harness.maint.xAdd(harness.stream(topic), "*", {
			payload: Buffer.from(encode("m")),
		});
	}

	it(
		"replaces the read client and keeps delivering when a read never answers",
		async () => {
			using proxy = await FaultProxy.start(REDIS_URL);
			const probe = new ReadDeadlineProbe();
			await using harness = await BrokerHarness.start(
				{
					members: [{ name: "deadline-read", maxAttempts: 3 }],
					redis: { url: proxy.url },
					managedReplacement: probe.recovery,
				},
				probe,
			);
			const topic = "orders";
			const deliveries = new Deliveries();
			await harness.broker.consume(
				subscription(topic, "deadline-read"),
				deliveries.deliver,
			);

			proxy.stallOn("XREADGROUP");
			await probe.waitForStall("xReadGroup");

			expect(probe.consumerStoppedCalls).toEqual([]);

			proxy.resume();
			await publish(harness, topic);
			await waitFor(() => deliveries.messages.length === 1, {
				timeout: STALL_TIMEOUT,
				message: "the consumer should deliver again once the stall clears",
			});
		},
		CASE_TIMEOUT,
	);

	it(
		"reports a stalled reclaim turn, never a reclaim failure",
		async () => {
			using proxy = await FaultProxy.start(REDIS_URL);
			const probe = new ReadDeadlineProbe();
			await using harness = await BrokerHarness.start(
				{
					members: [{ name: "deadline-claim", maxAttempts: 3 }],
					redis: { url: proxy.url },
					managedReplacement: probe.recovery,
				},
				probe,
			);
			const topic = "orders";
			const deliveries = new Deliveries();
			proxy.stallOn("XAUTOCLAIM");
			await harness.broker.consume(
				subscription(topic, "deadline-claim"),
				deliveries.deliver,
			);

			await probe.waitForStall("xAutoClaim");

			expect(probe.reclaimFailures).toEqual([]);
			expect(probe.consumerStoppedCalls).toEqual([]);

			proxy.resume();
			await publish(harness, topic);
			await waitFor(() => deliveries.messages.length === 1, {
				timeout: STALL_TIMEOUT,
				message: "the consumer should deliver again once the stall clears",
			});
		},
		CASE_TIMEOUT,
	);

	it(
		"reports a stalled delivery-count batch, never a reclaim failure",
		async () => {
			using proxy = await FaultProxy.start(REDIS_URL);
			const probe = new ReadDeadlineProbe();
			await using harness = await BrokerHarness.start(
				{
					members: [{ name: "deadline-pending", maxAttempts: 3 }],
					redis: { url: proxy.url },
					managedReplacement: probe.recovery,
				},
				probe,
			);
			const topic = "orders";
			const deliveries = new Deliveries();
			// nack() is a no-op that issues no command, so the entry stays in the PEL
			// for the reclaim turn and no ack can deadlock behind the stall.
			deliveries.mode = "nack";
			await harness.broker.consume(
				subscription(topic, "deadline-pending"),
				deliveries.deliver,
			);
			await publish(harness, topic);
			await waitFor(() => deliveries.messages.length >= 1, {
				timeout: STALL_TIMEOUT,
				message: "the first delivery should land before the stall is armed",
			});

			proxy.stallOn("$8\r\nXPENDING\r\n");
			await harness.makePendingEligible(
				topic,
				harness.group(topic, "deadline-pending"),
			);
			await probe.waitForStall("xPendingRange");

			expect(probe.reclaimFailures).toEqual([]);
			expect(probe.consumerStoppedCalls).toEqual([]);

			proxy.resume();
			const before = deliveries.messages.length;
			await publish(harness, topic);
			await waitFor(() => deliveries.messages.length > before, {
				timeout: STALL_TIMEOUT,
				message: "the consumer should deliver again once the stall clears",
			});
		},
		CASE_TIMEOUT,
	);

	it(
		"does not fire on a handler batch that outlives the deadline",
		async () => {
			const probe = new RecordingBrokerProbe();
			const clientName = `flume-slow-${Date.now()}`;
			await using harness = await BrokerHarness.start(
				{
					members: [{ name: "slow", maxAttempts: 3 }],
					redis: { url: REDIS_URL, name: clientName },
					readCount: 1,
				},
				probe,
			);
			const topic = "orders";
			const delivered: DeliveredMessage[] = [];
			await harness.broker.consume(subscription(topic, "slow"), async (msg) => {
				delivered.push(msg);
				// Past the 5100ms deadline: a deadline that spanned handler dispatch
				// would destroy this consumer's read client mid-batch.
				await sleep(5300);
				await msg.ack();
			});

			await publish(harness, topic);
			await waitFor(() => delivered.length === 1, {
				timeout: STALL_TIMEOUT,
				message: "the slow handler should receive the first message",
			});
			const before = await harness.clientIds(clientName);

			await publish(harness, topic);
			await waitFor(() => delivered.length === 2, {
				timeout: STALL_TIMEOUT,
				message: "the slow handler should receive the second message",
			});

			expect(new Set(await harness.clientIds(clientName))).toEqual(
				new Set(before),
			);
			expect(
				probe.consumerStalledCalls.filter(
					(s) => s.error.name === "ReadDeadlineError",
				),
			).toEqual([]);
		},
		CASE_TIMEOUT,
	);
});
