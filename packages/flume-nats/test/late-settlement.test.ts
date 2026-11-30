import { expect, it } from "bun:test";
import {
	DeliveryMode,
	Flume,
	JsonCodec,
	JsonRecord,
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
const retryDelayMs = 40;
const redeliveryWindowMs = 1000;

it.each(["returns", "throws"] as const)(
	"writes no settlement and starts no third delivery when a handler %s after its lease lapsed",
	async (outcome) => {
		await using harness = await NatsHarness.start();
		const sub = new Subscription({
			topic: new Topic(uniqueTopic()),
			namespace: "service",
			name: "late",
			delivery: DeliveryMode.Competing,
			retry: new RetryPolicy({ maxAttempts: 5 }),
			retryDelay: { initialMs: retryDelayMs / 2, maximumMs: retryDelayMs },
			handler: { async handle() {} },
			execution: { slots: 2, handlerDeadlineMs: 200, leaseMs },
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
		const counts: number[] = [];
		const first = Promise.withResolvers<void>(),
			second = Promise.withResolvers<void>();
		app.on(topology.manifest.requireSubscription(sub), {
			async handle(event) {
				counts.push(event.deliveryCount);
				if (event.deliveryCount === 1) {
					await first.promise;
					if (outcome === "throws") throw new Error("late failure");
				} else if (event.deliveryCount === 2) await second.promise;
			},
		});
		await app.start();
		try {
			await app.emit(sub.topic.name, new JsonRecord([["test", "default"]]));
			await waitFor(() => counts.length === 2, { timeout: leaseMs + 5000 });
			first.resolve();
			await waitFor(
				() =>
					probe.processedCalls.length +
						probe.ackFailedCalls.length +
						probe.failedCalls.length >
					0,
			);
			await expect(
				waitFor(() => counts.length > 2, { timeout: redeliveryWindowMs }),
			).rejects.toThrow();
			expect(counts).toEqual([1, 2]);
			expect(written).toEqual([]);
		} finally {
			first.resolve();
			second.resolve();
			replies.unsubscribe();
			await app.stop();
		}
	},
	leaseMs + 10000,
);
