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
const heldDeadlineMs = 2000;

const lateFinishes = [
	[
		"returns",
		() => {},
		(probe: FakeProbe) => probe.ackFailedCalls.length,
		(probe: FakeProbe) => probe.failedCalls.length,
	],
	[
		"throws",
		() => {
			throw new Error("late failure");
		},
		(probe: FakeProbe) => probe.failedCalls.length,
		(probe: FakeProbe) => probe.ackFailedCalls.length,
	],
] as const;

async function lateWorker(
	harness: NatsHarness,
	handle: (event: Event) => Promise<void>,
	deadlineMs = handlerDeadlineMs,
) {
	const sub = new Subscription({
		topic: new Topic(uniqueTopic()),
		namespace: "service",
		name: "late",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 5 }),
		retryDelay: { initialMs: retryDelayMs / 2, maximumMs: retryDelayMs },
		handler: { async handle() {} },
		execution: { slots: 2, handlerDeadlineMs: deadlineMs, leaseMs },
	});
	const topology = await harness.provision({
		subscriptions: [sub],
		ackWaitMs: leaseMs,
	});
	const member = topology.manifest.requireSubscription(sub);
	const replies = await harness.observeAcks(competingAddress(sub));
	const written: string[] = [];
	void (async () => {
		for await (const reply of replies) written.push(reply.string());
	})();
	const host = async (
		probe: FakeProbe,
		run: (event: Event) => Promise<void>,
	) => {
		const app = new Flume({
			namespace: "service",
			broker: await harness.startBroker(),
			codec: new JsonCodec(),
			clock: new SystemClock(),
			probe,
		});
		app.on(member, {
			handle: (event) =>
				event.payload === "control" ? Promise.resolve() : run(event),
		});
		await app.start();
		return app;
	};
	const probe = new FakeProbe();
	const app = await host(probe, handle);
	const successors: Flume[] = [];
	return {
		probe,
		written,
		emit: (payload: string) => app.emit(sub.topic.name, payload),
		halt: () => app.stop(),
		async successor(run: (event: Event) => Promise<void>) {
			const next = new FakeProbe();
			successors.push(await host(next, run));
			return next;
		},
		async stop() {
			replies.unsubscribe();
			await app.stop();
			for (const next of successors) await next.stop();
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

describe("a handler that finishes after stop()", () => {
	it.each(lateFinishes)(
		"writes no settlement, reports nothing processed and runs again on a successor when it %s",
		async (_finish, finish, reported, unreported) => {
			await using harness = await NatsHarness.start();
			const held = Promise.withResolvers<void>();
			let startedAt = 0;
			const worker = await lateWorker(
				harness,
				async () => {
					startedAt = performance.now();
					await held.promise;
					finish();
				},
				heldDeadlineMs,
			);
			try {
				await worker.emit("held");
				await waitFor(() => worker.probe.handlerInvocations.length === 1);
				await worker.halt();
				expect(performance.now() - startedAt).toBeLessThan(heldDeadlineMs);
				held.resolve();
				await waitFor(() => reported(worker.probe) === 1);

				expect(unreported(worker.probe)).toBe(0);
				expect(worker.probe.processedCalls).toEqual([]);
				expect(worker.written).toEqual([]);

				const successor = await worker.successor(async () => {});
				await waitFor(() => successor.processedCalls.length === 1, {
					timeout: leaseMs + 5000,
				});
				expect(
					successor.handlerInvocations.map((msg) => msg.deliveryCount),
				).toEqual([2]);
				await waitFor(() => worker.written.length > 0);
				expect(worker.written).toEqual(["+ACK"]);
				expect(reported(worker.probe)).toBe(1);
			} finally {
				held.resolve();
				await worker.stop();
			}
		},
		leaseMs + 25000,
	);
});
