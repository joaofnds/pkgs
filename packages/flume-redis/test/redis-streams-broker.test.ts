import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setTimeout as sleep } from "node:timers/promises";
import {
	DeliveredMessage,
	DeliveryAdmission,
	DeliveryMode,
	EventHandler,
	PublishOutcomeError,
	RetryPolicy,
	SettlementUnconfirmedError,
	StartFrom,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { waitFor } from "@joaofnds/flume-tck";
import { Throughput, Ticker } from "@joaofnds/throughput";
import { BrokerAlreadyConnectedError, RedisStreamsBroker } from "../src/index";
import { RecordingBrokerProbe } from "../src/test-support/recording-broker-probe";
import { BrokerHarness, disconnectedOptions } from "./support/harness";

// Adapter-specific behaviors that assert Redis Streams internals — the PEL, the
// read loop's reclaim turn and its cursor, the arbitration between fresh and pending work. The cross-adapter port contract
// (delivery, retry, dead-letter, competing, broadcast, startFrom) lives in
// conformance.test.ts via @joaofnds/flume-tck and is not duplicated here.

const NOOP_HANDLER: EventHandler = { async handle() {} };

function subscription(
	topic: string,
	name: string,
	options: { delivery?: DeliveryMode; startFrom?: StartFrom } = {},
): Subscription {
	return new Subscription({
		topic: new Topic(topic),
		name,
		handler: NOOP_HANDLER,
		retry: new RetryPolicy({ maxAttempts: 3 }),
		delivery: options.delivery ?? DeliveryMode.Competing,
		startFrom: options.startFrom,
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

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);

async function observeTurns(harness: BrokerHarness, stream: string) {
	const monitor = harness.maint.duplicate();
	await monitor.connect();
	const turns: { command: string; at: number }[] = [];
	try {
		await monitor.monitor((reply) => {
			const line = String(reply);
			const turn = /^(\d+\.\d+) \[.*?\] "(XREADGROUP|XAUTOCLAIM)"/i.exec(line);
			if (turn && line.includes(`"${stream}"`))
				turns.push({
					command: turn[2].toUpperCase(),
					at: Number(turn[1]) * 1000,
				});
		});
		return { turns, [Symbol.dispose]: () => monitor.destroy() };
	} catch (error) {
		monitor.destroy();
		throw error;
	}
}

class FakeTicker implements Ticker {
	stopped = false;

	start(): void {}

	stop(): void {
		this.stopped = true;
	}
}

class FakeTickers {
	readonly built: FakeTicker[] = [];

	next = (): FakeTicker => {
		const ticker = new FakeTicker();
		this.built.push(ticker);
		return ticker;
	};
}

describe("RedisStreamsBroker (Redis-specific mechanics)", () => {
	let harness: BrokerHarness;
	let broker: RedisStreamsBroker;

	beforeEach(async () => {
		harness = await BrokerHarness.start({
			members: [{ name: "h", maxAttempts: 3 }],
		});
		broker = harness.broker;
	}, 30_000);

	afterEach(async () => {
		await harness.stop();
	}, 30_000);

	it("removes an acked message from the pending set", async () => {
		const topic = "orders";
		const deliveries = new Deliveries();
		await broker.consume(subscription(topic, "h"), deliveries.deliver);

		await broker.publish(new Topic(topic), encode("once"));
		await waitFor(() => deliveries.messages.length === 1);

		const id = deliveries.messages[0].id;
		await waitFor(
			async () =>
				(await harness.pendingCount(topic, harness.group(topic, "h"), id)) ===
				0,
			{ message: "acked message should leave the PEL" },
		);
	});

	it("confirms concurrent acknowledgements of a single delivered entry", async () => {
		const topic = "orders";
		const delivery = Promise.withResolvers<DeliveredMessage>();
		const release = Promise.withResolvers<void>();
		await broker.consume(subscription(topic, "h"), async (msg) => {
			delivery.resolve(msg);
			await release.promise;
		});
		try {
			await broker.publish(new Topic(topic), encode("once"));
			const msg = await delivery.promise;
			await expect(Promise.all([msg.ack(), msg.ack()])).resolves.toEqual([
				undefined,
				undefined,
			]);
			expect(
				await harness.pendingCount(topic, harness.group(topic, "h"), msg.id),
			).toBe(0);
		} finally {
			release.resolve();
		}
	});

	it("reports server rejection when the destination stream is absent", async () => {
		const topic = new Topic("orders");

		await harness.maint.del(harness.stream(topic));
		const sent = broker.publish(topic, encode("absent"));

		await expect(sent).rejects.toMatchObject({ outcome: "rejected" });
		await expect(sent).rejects.toBeInstanceOf(PublishOutcomeError);
		expect(await harness.keyExists(harness.stream(topic))).toBe(false);
	});

	it.each([1, 2])(
		"leaves every acknowledgement unconfirmed when %i of two entries already left the pending set",
		async (alreadySettled) => {
			const topic = "orders";
			const stream = harness.stream(topic);
			const group = harness.group(topic, "h");
			const pending = await Promise.all([
				harness.maint.xAdd(stream, "*", { payload: "one" }),
				harness.maint.xAdd(stream, "*", { payload: "two" }),
			]);
			const release = Promise.withResolvers<void>();
			const deliveries: DeliveredMessage[] = [];
			await broker.consume(subscription(topic, "h"), async (msg) => {
				deliveries.push(msg);
				await release.promise;
			});
			try {
				await waitFor(() => deliveries.length === 2);
				expect(
					await harness.maint.xAck(
						stream,
						group,
						pending.slice(0, alreadySettled),
					),
				).toBe(alreadySettled);

				const outcomes = await Promise.allSettled(
					deliveries.map((msg) => msg.ack()),
				);

				expect(outcomes).toEqual(
					Array(2).fill({
						status: "rejected",
						reason: expect.any(SettlementUnconfirmedError),
					}),
				);
				expect((await harness.maint.xPending(stream, group)).pending).toBe(0);
			} finally {
				release.resolve();
			}
		},
	);

	it("redelivers a nacked message from the consumer's read loop", async () => {
		const topic = "orders";
		const deliveries = new Deliveries();
		deliveries.mode = "nack";
		await broker.consume(subscription(topic, "h"), deliveries.deliver);

		await broker.publish(new Topic(topic), encode("stuck"));

		await waitFor(() => deliveries.messages.length === 1);
		await harness.makePendingEligible(topic, harness.group(topic, "h"));
		await waitFor(() => deliveries.messages.some((m) => m.deliveryCount >= 2), {
			message: "a nacked message should come back through the read loop",
		});
	});

	it("redelivers a backlog larger than one claim page without re-claiming the head", async () => {
		await using paged = await BrokerHarness.start({
			members: [{ name: "h", maxAttempts: 3 }],
			readCount: 5,
		});

		const topic = "orders";
		const deliveries = new Deliveries();
		deliveries.mode = "nack";
		await paged.broker.consume(subscription(topic, "h"), deliveries.deliver);

		const backlog = 12;
		for (let i = 0; i < backlog; i++) {
			await paged.broker.publish(new Topic(topic), encode(`m${i}`));
		}

		await waitFor(() => deliveries.messages.length === backlog);
		await paged.makePendingEligible(topic, paged.group(topic, "h"));

		const redeliveredIds = (): Set<string> =>
			new Set(
				deliveries.messages
					.filter((m) => m.deliveryCount >= 2)
					.map((m) => m.id),
			);
		await waitFor(() => redeliveredIds().size === backlog, {
			message: "every nacked message in the backlog should be redelivered",
		});
	});

	it("refuses a one-millisecond pull budget before starting the reader", async () => {
		const admission = new DeliveryAdmission();
		await using h = await BrokerHarness.start({
			members: [{ name: "h", maxAttempts: 3 }],
			admission,
			reclaim: { minIdleTime: 20002 },
			transport: { settlement: { timeoutMs: 5000 } },
		});
		await expect(
			h.broker.prepare(subscription("orders", "h"), async () => {}),
		).rejects.toMatchObject({
			field: "redis.subscription.execution.leaseMs",
		});
		expect(admission.snapshot().bindings).toBe(0);
	});

	it("yields after an expired pull grant and delivers when the next grant has time", async () => {
		const firstGrantExpiryCheck = 2;
		let now = 0,
			expiredChecks = 0,
			recovered = false;
		const admission = new DeliveryAdmission({
			now: () => {
				// The cap keeps a hot-loop regression observable without starving the test process.
				if (!recovered && expiredChecks < 100) {
					expiredChecks++;
					now += 30000;
					if (expiredChecks === firstGrantExpiryCheck)
						setTimeout(() => {
							recovered = true;
						}, 0);
				}
				return now;
			},
			random: Math.random,
			after: (ms, fn) => {
				const timer = setTimeout(fn, ms);
				return () => clearTimeout(timer);
			},
		});
		await using h = await BrokerHarness.start({
			members: [{ name: "h", maxAttempts: 3 }],
			admission,
		});
		await h.broker.publish(new Topic("orders"), encode("waiting"));
		const done = Promise.withResolvers<void>();
		const reader = await h.broker.prepare(
			subscription("orders", "h"),
			async (msg) => {
				await msg.ack();
				done.resolve();
			},
		);

		await reader.activate();
		await done.promise;

		expect(expiredChecks).toBeGreaterThanOrEqual(firstGrantExpiryCheck);
		expect(expiredChecks).toBeLessThan(100);
		expect(recovered).toBe(true);
	});

	it("spaces native reclaim scans while the next pending page is already eligible", async () => {
		const interval = 1000;
		await using h = await BrokerHarness.start({
			members: [{ name: "h", maxAttempts: 3 }],
			readCount: 1,
			reclaim: { interval, staggerMs: 0 },
		});
		const topic = "orders",
			stream = h.stream(topic),
			group = h.group(topic, "h");
		await h.maint.xAdd(stream, "*", { payload: "one" });
		await h.maint.xAdd(stream, "*", { payload: "two" });
		await h.maint.xReadGroup(group, "earlier", [{ key: stream, id: ">" }], {
			COUNT: 2,
		});
		await h.makePendingEligible(topic, group);
		const deliveries = new Deliveries();
		await h.broker.consume(subscription(topic, "h"), deliveries.deliver);
		using wire = await observeTurns(h, stream);
		const scans = () =>
			wire.turns.filter((turn) => turn.command === "XAUTOCLAIM");
		await waitFor(() => deliveries.messages.length >= 2 && scans().length >= 2);
		const [first, second] = scans();
		expect(deliveries.messages.map((msg) => msg.deliveryCount)).toEqual([2, 2]);
		// Redis timestamps include local transport jitter between send and observation.
		expect(second.at - first.at).toBeGreaterThanOrEqual(interval - 25);
	});

	it("gives both native paths a turn within two reservations with unread fresh work", async () => {
		await using h = await BrokerHarness.start({
			members: [{ name: "h", execution: { slots: 1 } }],
			readCount: 1,
			reclaim: { interval: 250, staggerMs: 0, throughputThreshold: 0 },
		});
		const member = h.manifest.topics[0].subscriptions[0];
		const sub = new Subscription({
			...member,
			retry: new RetryPolicy({ maxAttempts: member.maxAttempts }),
			handler: NOOP_HANDLER,
		});
		const stream = h.stream(member.topic),
			group = h.group("orders", "h");
		const pending = String(
			await h.maint.xAdd(stream, "*", { payload: "pending" }),
		);
		await h.maint.xReadGroup(group, "earlier", [{ key: stream, id: ">" }]);
		const fresh = await Promise.all(
			Array.from({ length: 8 }, () =>
				h.maint.xAdd(stream, "*", { payload: "fresh" }).then(String),
			),
		);
		const first = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const third = Promise.withResolvers<void>(),
			stop = Promise.withResolvers<void>();
		const seen: string[] = [];
		try {
			await h.broker.consume(sub, async (msg) => {
				seen.push(msg.id);
				if (seen.length === 1) {
					first.resolve();
					await release.promise;
				}
				if (seen.length === 3) {
					third.resolve();
					await stop.promise;
				}
				await msg.ack();
			});
			using wire = await observeTurns(h, stream);
			await first.promise;
			expect(seen).toEqual([fresh[0]]);
			await h.maint.sendCommand([
				"XCLAIM",
				stream,
				group,
				"earlier",
				"0",
				pending,
				"IDLE",
				"120000",
				"JUSTID",
			]);
			await sleep(325);
			const baseline = wire.turns.length;
			release.resolve();
			await third.promise;
			await waitFor(() => wire.turns.length >= baseline + 2);
			expect(
				wire.turns
					.slice(baseline)
					.map((turn) => turn.command)
					.sort(),
			).toEqual(["XAUTOCLAIM", "XREADGROUP"]);
			expect(seen.slice(1).sort()).toEqual([pending, fresh[1]].sort());
			const [nativeGroup] = await h.maint.xInfoGroups(stream);
			expect(nativeGroup.lag).toBe(6);
		} finally {
			release.resolve();
			stop.resolve();
		}
	});

	it("builds one throughput for the broker gauge and one for each consumer", async () => {
		const tickers = new FakeTickers();
		await using own = await BrokerHarness.start(
			{ members: [{ name: "h", maxAttempts: 3 }] },
			undefined,
			() => new Throughput(60, 1000, tickers.next()),
		);

		await own.broker.consume(
			subscription("orders", "h"),
			new Deliveries().deliver,
		);

		expect(tickers.built).toHaveLength(2);
	});

	it("stops only the NOGROUP-stopped consumer's own throughput timer", async () => {
		const probe = new RecordingBrokerProbe();
		const tickers = new FakeTickers();
		await using own = await BrokerHarness.start(
			{ members: [{ name: "h", maxAttempts: 3 }] },
			probe,
			() => new Throughput(60, 1000, tickers.next()),
		);
		const topic = "orders";
		await own.broker.consume(
			subscription(topic, "h"),
			new Deliveries().deliver,
		);

		await own.destroyConsumerGroup(topic, own.group(topic, "h"));
		await waitFor(() => probe.consumerStoppedCalls.length >= 1, {
			message: "destroying a live consumer's group should stop the consumer",
		});

		expect(tickers.built[1].stopped).toBe(true);
		expect(tickers.built[0].stopped).toBe(false);
	});

	it("leaves both throughput timers alone when a stopped consumer is stopped again", async () => {
		const probe = new RecordingBrokerProbe();
		const tickers = new FakeTickers();
		await using own = await BrokerHarness.start(
			{ members: [{ name: "h", maxAttempts: 3 }] },
			probe,
			() => new Throughput(60, 1000, tickers.next()),
		);
		const topic = "orders";
		const running = await own.broker.consume(
			subscription(topic, "h"),
			new Deliveries().deliver,
		);
		await own.destroyConsumerGroup(topic, own.group(topic, "h"));
		await waitFor(() => probe.consumerStoppedCalls.length >= 1);

		await running.stop();

		expect(tickers.built[1].stopped).toBe(true);
		expect(tickers.built[0].stopped).toBe(false);
	});

	describe("connect", () => {
		it("refuses a second connect and leaves the first connection usable", async () => {
			const topic = "orders";
			const deliveries = new Deliveries();
			await broker.consume(subscription(topic, "h"), deliveries.deliver);

			await expect(broker.connect()).rejects.toBeInstanceOf(
				BrokerAlreadyConnectedError,
			);

			await broker.publish(new Topic(topic), encode("after the refusal"));
			await waitFor(() => deliveries.messages.length === 1, {
				message: "the refused connect should leave the first connection intact",
			});
		});

		it("resets its clients when the connection fails, so a retry is not refused", async () => {
			const unreachable = new RedisStreamsBroker({
				...disconnectedOptions(),
				redis: {
					url: "redis://localhost:6399",
					socket: { reconnectStrategy: false },
				},
			});

			await expect(unreachable.connect()).rejects.toThrow();

			await expect(unreachable.connect()).rejects.not.toBeInstanceOf(
				BrokerAlreadyConnectedError,
			);
		});
	});
});
