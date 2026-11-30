import { expect, it } from "bun:test";
import {
	DeliveredMessage,
	DeliveryAdmissionError,
	DeliveryMode,
	Envelope,
	EventId,
	Flume,
	JsonCodec,
	PublishOutcomeError,
	PublishWindow,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	SystemClock,
	Topic,
} from "@joaofnds/flume";
import { FakeProbe } from "@joaofnds/flume/testing";
import { waitFor } from "@joaofnds/flume-tck";
import { FaultProxy } from "@joaofnds/flume-test-support";
import { RedisCommandRefused } from "../src/redis-command-refused";
import { watchedTransaction } from "../src/redis-parking-native";
import { testCommandLane } from "./support/command-lane";
import { BrokerHarness, REDIS_URL } from "./support/harness";

it("limits publishes while the broker reply is lost and settles a held delivery on its reserved connection", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using fixture = await BrokerHarness.start({
		members: [{ name: "receiver", maxAttempts: 1 }],
		redis: { url: proxy.url },
		transport: { publish: { maxCount: 1, timeoutMs: 300 } },
	});
	const topic = new Topic("orders");
	const held = Promise.withResolvers<DeliveredMessage>();
	const release = Promise.withResolvers<void>();
	const sub = new Subscription({
		topic,
		name: "receiver",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		handler: { async handle() {} },
	});
	await fixture.broker.consume(sub, async (message) => {
		held.resolve(message);
		await release.promise;
	});
	try {
		await fixture.broker.publish(topic, Uint8Array.of(1));
		const delivery = await held.promise;
		const dropped = proxy.dropRepliesAfter("XADD");
		const first = fixture.broker
			.publish(topic, Uint8Array.of(2))
			.catch((error: unknown) => error);
		await dropped;
		expect(await fixture.streamLength(topic)).toBe(2);

		// Copying a detached view throws. Capacity refusal must precede that copy.
		const detached = new Uint8Array(1);
		structuredClone(detached.buffer, { transfer: [detached.buffer] });
		await expect(fixture.broker.publish(topic, detached)).rejects.toMatchObject(
			{ outcome: "refused", reason: "capacity" },
		);
		const burst = await Promise.allSettled(
			Array.from({ length: 32 }, () =>
				fixture.broker.publish(topic, Uint8Array.of(3)),
			),
		);
		expect(
			burst.every(
				(item) =>
					item.status === "rejected" &&
					item.reason instanceof PublishOutcomeError &&
					item.reason.outcome === "refused",
			),
		).toBe(true);
		expect(fixture.broker.publishWindow.snapshot().count).toBe(1);
		await delivery.ack();
		expect(
			await fixture.pendingCount(
				topic.name,
				fixture.group(topic.name, sub.name),
				delivery.id,
			),
		).toBe(0);
		expect(await first).toMatchObject({ outcome: "unknown" });

		proxy.resume();
		await waitFor(() => fixture.broker.publishWindow.snapshot().count === 0);
		await waitFor(async () => {
			try {
				await fixture.broker.publish(topic, Uint8Array.of(4));
				return true;
			} catch (error) {
				if (error instanceof PublishOutcomeError && error.outcome === "refused")
					return false;
				throw error;
			}
		});
		expect(
			(await fixture.entries(topic)).map((entry) => [...entry.payload]),
		).toEqual([[1], [2], [4]]);
	} finally {
		proxy.resume();
		release.resolve();
	}
});

it("distinguishes a queued command from bytes already given to a corked Redis socket", async () => {
	await using fixture = await BrokerHarness.start();
	const topic = new Topic("orders");
	const stream = fixture.stream(topic);
	const lane = testCommandLane({ url: REDIS_URL }, 3, 500);
	await lane.open(new AbortController().signal);
	try {
		const physical = lane.sockets.current();
		if (!physical) throw new Error("Redis socket was not observed");
		physical.socket.cork();
		const credit = new PublishWindow({ maxCount: 3 });
		const firstCredit = credit.transport(80 * 1024);
		const first = lane
			.execute(
				performance.now() + 2000,
				(writer) =>
					writer.xAddNoMkStream(stream, "*", {
						payload: Buffer.alloc(80 * 1024),
					}),
				firstCredit.release,
			)
			.catch((error: unknown) => error);
		const secondCredit = credit.transport(1);
		const second = lane
			.execute(
				performance.now() + 200,
				(writer) => writer.xAddNoMkStream(stream, "*", { payload: "x" }),
				secondCredit.release,
			)
			.catch((error: unknown) => error);
		const queue = lane.client._getQueue();
		await waitFor(() => physical.socket.writableNeedDrain);
		expect(physical.socket.writableLength).toBeGreaterThanOrEqual(80 * 1024);
		await waitFor(() => queue.isWaitingToWrite());
		expect(queue.pendingCount).toBe(2);

		expect(await second).toBeInstanceOf(RedisCommandRefused);
		const uncertain = await first;
		expect(uncertain).toBeInstanceOf(Error);
		expect(uncertain).not.toBeInstanceOf(RedisCommandRefused);
		await physical.closed;
		await waitFor(() => credit.snapshot().count === 0);
		expect(physical.socket.writableLength).toBe(0);
		expect(queue.pendingCount).toBe(0);
		expect(await fixture.streamLength(topic)).toBe(0);
	} finally {
		await lane.close();
	}
});

it("returns the retained logical ID on a lost facade reply and reuses it on a host retry", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using fixture = await BrokerHarness.start({
		redis: { url: proxy.url },
		transport: { publish: { timeoutMs: 200 } },
	});
	const topic = new Topic("orders");
	const app = new Flume({
		namespace: "producer",
		broker: fixture.broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	const dropped = proxy.dropRepliesAfter("XADD");
	const uncertain = app
		.emit(topic.name, "receipt", { id: "job-1" })
		.catch((error: unknown) => error);
	await dropped;
	const [first] = await fixture.entries(topic);

	const id = new EventId({ producer: "producer", value: "job-1" });
	expect(Envelope.parse(first.payload).id).toEqual(id);
	expect(await uncertain).toMatchObject({ outcome: "unknown", eventId: id });
	proxy.resume();
	await waitFor(async () => {
		try {
			await app.emit(topic.name, "receipt", { id: "job-1" });
			return true;
		} catch (error) {
			if (error instanceof PublishOutcomeError && error.outcome === "refused")
				return false;
			throw error;
		}
	});
	expect(
		(await fixture.entries(topic)).map(
			(entry) => Envelope.parse(entry.payload).id,
		),
	).toEqual([id, id]);
});

it("rejects disconnected publishes without replaying them on the next socket", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using fixture = await BrokerHarness.start({
		redis: { url: proxy.url },
		transport: { publish: { maxCount: 2, timeoutMs: 300 } },
	});
	const topic = new Topic("orders");
	proxy.refuseNew();
	proxy.sever();
	await waitFor(() => fixture.broker.lifetime.state.status === "stalled");

	const burst = await Promise.allSettled(
		Array.from({ length: 20 }, () =>
			fixture.broker.publish(topic, Uint8Array.of(9)),
		),
	);
	expect(
		burst.every(
			(item) =>
				item.status === "rejected" &&
				item.reason instanceof PublishOutcomeError &&
				item.reason.outcome === "refused",
		),
	).toBe(true);
	expect(fixture.broker.publishWindow.snapshot()).toEqual({
		count: 0,
		bytes: 0,
	});
	proxy.acceptNew();
	await waitFor(() => fixture.broker.lifetime.state.status === "running");
	await fixture.broker.publish(topic, Uint8Array.of(1));
	expect(
		(await fixture.entries(topic)).map((entry) => [...entry.payload]),
	).toEqual([[1]]);
});

it("retires SDK commands, socket bytes and their credits before close completes", async () => {
	await using fixture = await BrokerHarness.start();
	const topic = new Topic("orders");
	const lane = testCommandLane({ url: REDIS_URL }, 4, 5000);
	await lane.open(new AbortController().signal);
	try {
		const physical = lane.sockets.current();
		if (!physical) throw new Error("missing Redis socket");
		const stream = fixture.stream(topic);
		const window = new PublishWindow();
		physical.socket.cork();
		const operations = Array.from({ length: 3 }, () => {
			const credit = window.transport(80 * 1024);
			return lane.execute(
				credit.deadline,
				(writer) =>
					writer.xAddNoMkStream(stream, "*", {
						payload: Buffer.alloc(80 * 1024),
					}),
				credit.release,
			);
		});
		const outcomes = Promise.allSettled(operations);
		await waitFor(
			() =>
				physical.socket.writableNeedDrain &&
				lane.client._getQueue().isWaitingToWrite(),
		);

		await lane.close();

		const [written, ...queued] = await outcomes;
		expect(written).toMatchObject({
			status: "rejected",
			reason: expect.any(Error),
		});
		if (written.status !== "rejected")
			throw new Error("corked command resolved during close");
		expect(written.reason).not.toBeInstanceOf(RedisCommandRefused);
		expect(
			queued.every(
				(item) =>
					item.status === "rejected" &&
					item.reason instanceof RedisCommandRefused,
			),
		).toBe(true);
		expect(physical.socket.writableLength).toBe(0);
		expect(lane.client._getQueue().pendingCount).toBe(0);
		expect(window.snapshot()).toEqual({ count: 0, bytes: 0 });
		expect(await fixture.streamLength(topic)).toBe(0);
	} finally {
		await lane.close();
	}
});

it("keeps its socket when a delivery's own admission check refuses a watched transaction", async () => {
	const lane = testCommandLane({ url: REDIS_URL }, 2, 3000);
	await lane.open(new AbortController().signal);
	try {
		const connection = () =>
			lane.run((writer) => writer.sendCommand(["CLIENT", "ID"]));
		const before = await connection();

		const refused = await watchedTransaction(
			lane,
			performance.now() + 3000,
			["flume:lane:admission"],
			() => Promise.resolve(),
			async () => {
				throw new DeliveryAdmissionError("lease");
			},
		).catch((error: unknown) => error);

		expect(refused).toEqual(new DeliveryAdmissionError("lease"));
		expect(await connection()).toBe(before);
	} finally {
		await lane.close();
	}
});

it("keeps an answered command charged while its socket still owns a write buffer", async () => {
	await using fixture = await BrokerHarness.start();
	const topic = new Topic("orders");
	const lane = testCommandLane({ url: REDIS_URL }, 2, 3000);
	await lane.open(new AbortController().signal);
	try {
		const physical = lane.sockets.current();
		if (!physical) throw new Error("missing Redis socket");
		const stream = fixture.stream(topic);
		const window = new PublishWindow();
		const send = (body: Buffer) => {
			const charge = window.transport(body.length);
			return lane.execute(
				charge.deadline,
				(writer) => writer.xAddNoMkStream(stream, "*", { payload: body }),
				charge.release,
			);
		};
		physical.socket.pause();
		const answered = send(Buffer.from("ready"));
		await waitFor(async () => (await fixture.streamLength(topic)) === 1);
		physical.socket.cork();
		const buffered = send(Buffer.alloc(80 * 1024));
		await waitFor(() => physical.socket.writableLength >= 80 * 1024);

		physical.socket.resume();
		expect(await answered).toBeString();
		expect(window.snapshot().count).toBe(2);

		physical.socket.uncork();
		await buffered;
		await waitFor(() => window.snapshot().count === 0);
		expect(await fixture.streamLength(topic)).toBe(2);
	} finally {
		await lane.close();
	}
});

it("charges staging and wire copies to one byte ceiling before Redis receives the publish", async () => {
	await using fixture = await BrokerHarness.start({
		transport: { publish: { maxBytes: 64 * 1024 } },
	});
	const topic = new Topic("orders");
	const app = new Flume({
		namespace: "producer",
		broker: fixture.broker,
		clock: new SystemClock(),
		codec: new JsonCodec(),
		probe: new FakeProbe(),
	});
	const input = new Uint8Array(24 * 1024);

	await expect(app.emitEncoded(topic.name, input)).rejects.toMatchObject({
		outcome: "refused",
	});
	expect(await fixture.streamLength(topic)).toBe(0);
	expect(fixture.broker.publishWindow.snapshot()).toEqual({
		count: 0,
		bytes: 0,
	});

	await fixture.broker.publish(topic, input);
	expect((await fixture.entries(topic))[0].payload.byteLength).toBe(
		input.byteLength,
	);
});

it("reports each of two held deliveries as unconfirmed by the settlement deadline while the shared settlement socket stops replying", async () => {
	const settlementDeadlineMs = 300;
	using proxy = await FaultProxy.start(REDIS_URL);
	await using fixture = await BrokerHarness.start({
		members: ["audit", "ledger"].map((name) => ({ name, maxAttempts: 1 })),
		redis: { url: proxy.url },
		transport: { settlement: { timeoutMs: settlementDeadlineMs } },
	});
	const topic = new Topic("orders");
	const release = Promise.withResolvers<void>();
	async function holdNext(name: string) {
		const held = Promise.withResolvers<DeliveredMessage>();
		await fixture.broker.consume(
			new Subscription({
				topic,
				name,
				delivery: DeliveryMode.Competing,
				retry: new RetryPolicy({ maxAttempts: 1 }),
				handler: { async handle() {} },
			}),
			async (message) => {
				held.resolve(message);
				await release.promise;
			},
		);
		return { delivery: held.promise };
	}
	try {
		const audit = await holdNext("audit");
		const ledger = await holdNext("ledger");
		await fixture.broker.publish(topic, Uint8Array.of(1));
		const deliveries = await Promise.all([audit.delivery, ledger.delivery]);
		const dropped = proxy.dropRepliesAfter("XACK");
		const began = performance.now();

		const outcomes = await Promise.allSettled(
			deliveries.map((delivery) => delivery.ack()),
		);

		const elapsed = performance.now() - began;
		await dropped;
		expect(outcomes).toEqual([
			{
				status: "rejected",
				reason: expect.any(SettlementUnconfirmedError),
			},
			{
				status: "rejected",
				reason: expect.any(SettlementUnconfirmedError),
			},
		]);
		expect(elapsed).toBeLessThan(settlementDeadlineMs + 500);
	} finally {
		proxy.resume();
		release.resolve();
	}
});

it("returns unconfirmed settlement after Redis removes the entry and its XACK reply is lost", async () => {
	using proxy = await FaultProxy.start(REDIS_URL);
	await using fixture = await BrokerHarness.start({
		members: [{ name: "worker", maxAttempts: 1 }],
		redis: { url: proxy.url },
		transport: { settlement: { timeoutMs: 200 } },
	});
	const topic = new Topic("orders");
	const sub = new Subscription({
		topic,
		name: "worker",
		delivery: DeliveryMode.Competing,
		retry: new RetryPolicy({ maxAttempts: 1 }),
		handler: { async handle() {} },
	});
	const held = Promise.withResolvers<DeliveredMessage>();
	const release = Promise.withResolvers<void>();
	await fixture.broker.consume(sub, async (msg) => {
		held.resolve(msg);
		await release.promise;
	});
	try {
		await fixture.broker.publish(topic, Uint8Array.of(1));
		const delivery = await held.promise;
		const dropped = proxy.dropRepliesAfter("XACK");
		const settling = delivery.ack().catch((cause: unknown) => cause);
		await dropped;
		expect(
			await fixture.pendingCount(
				topic.name,
				fixture.group(topic.name, sub.name),
				delivery.id,
			),
		).toBe(0);
		expect(await settling).toBeInstanceOf(SettlementUnconfirmedError);
	} finally {
		proxy.resume();
		release.resolve();
	}
});
