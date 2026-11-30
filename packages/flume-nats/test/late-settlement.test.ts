import { describe, expect, it } from "bun:test";
import {
	DeliveryMode,
	Event,
	Flume,
	JsonCodec,
	RetryPolicy,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { uniqueTopic, waitFor } from "@joaofnds/flume-tck";
import { competingAddress } from "../src/test-support/addresses";
import { NatsHarness } from "./support/nats-harness";

const leaseMs = 15000;
const handlerDeadlineMs = 200;
const retryDelayMs = 40;
const redeliveryWindowMs = 1000;

const lateFinishes = [
	["returns", () => {}, (probe: FakeProbe) => probe.ackFailedCalls.length],
	[
		"throws",
		() => {
			throw new Error("late failure");
		},
		(probe: FakeProbe) => probe.failedCalls.length,
	],
] as const;

async function lateWorker(
	harness: NatsHarness,
	handle: (event: Event) => Promise<void>,
) {
	const sub = new Subscription({
		topic: new Topic(uniqueTopic()),
		namespace: "service",
		name: "late",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		retryDelay: { initialMs: retryDelayMs / 2, maximumMs: retryDelayMs },
		handler: { async handle() {} },
		execution: { slots: 2, handlerDeadlineMs, leaseMs },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: leaseMs,
	});
	const replies = await harness.observeAcks(competingAddress(sub));
	const written: string[] = [];
	void (async () => {
		for await (const reply of replies) written.push(reply.string());
	})();
	const probe = new FakeProbe();
	const app = new Flume({
		namespace: "service",
		broker: await harness.startBroker(),
		codec: new JsonCodec(),
		clock: new SystemClock(),
		probe,
	});
	app.on(topology.manifest.requireSubscription(sub), {
		handle: (event) =>
			event.payload === "control" ? Promise.resolve() : handle(event),
	});
	await app.start();
	return {
		probe,
		written,
		emit: (payload: string) => app.emit(sub.topic.name, payload),
		async stop() {
			replies.unsubscribe();
			await app.stop();
		},
	};
}

describe("a handler that finishes after its deadline", () => {
	it.each(lateFinishes)(
		"writes no settlement and starts no redelivery when it %s within its lease",
		async (_finish, finish, reported) => {
			await using harness = await NatsHarness.start();
			const worker = await lateWorker(harness, async () => {
				await new Promise((done) => setTimeout(done, 2 * handlerDeadlineMs));
				finish();
			});
			try {
				await worker.emit("late");
				await waitFor(() => reported(worker.probe) === 1);

				await expect(
					waitFor(() => worker.probe.handlerInvocations.length > 1, {
						timeout: redeliveryWindowMs,
					}),
				).rejects.toThrow();
				expect(worker.written).toEqual([]);

				await worker.emit("control");
				await waitFor(() => worker.written.length > 0);
				expect(worker.written).toEqual(["+ACK"]);
			} finally {
				await worker.stop();
			}
		},
	);

	it.each(lateFinishes)(
		"writes no settlement and starts no third delivery when it %s after its lease lapsed",
		async (_finish, finish, reported) => {
			await using harness = await NatsHarness.start();
			const first = Promise.withResolvers<void>(),
				second = Promise.withResolvers<void>();
			const worker = await lateWorker(harness, async (event) => {
				if (event.deliveryCount > 1) return second.promise;
				await first.promise;
				finish();
			});
			try {
				await worker.emit("late");
				await waitFor(() => worker.probe.handlerInvocations.length === 2, {
					timeout: leaseMs + 5000,
				});
				first.resolve();
				await waitFor(() => reported(worker.probe) === 1);

				await expect(
					waitFor(() => worker.probe.handlerInvocations.length > 2, {
						timeout: redeliveryWindowMs,
					}),
				).rejects.toThrow();
				expect(
					worker.probe.handlerInvocations.map((msg) => msg.deliveryCount),
				).toEqual([1, 2]);
				expect(worker.written).toEqual([]);

				await worker.emit("control");
				await waitFor(() => worker.written.length > 0);
				expect(worker.written).toEqual(["+ACK"]);
			} finally {
				first.resolve();
				second.resolve();
				await worker.stop();
			}
		},
		leaseMs + 10000,
	);
});
