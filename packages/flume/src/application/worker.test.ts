import { beforeEach, describe, expect, it } from "bun:test";
import { DeadLetter } from "../domain/dead-letter";
import {
	type Bytes,
	type Consumer,
	ConsumerLifetime,
	type DeliveredMessage,
	DeliveryMode,
	Dispatcher,
	DuplicateSubscriptionError,
	Envelope,
	type EventHandler,
	EventId,
	InvalidDeliveryError,
	JsonCodec,
	MAX_PARKING_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	type PreparedConsumer,
	type Probe,
	RetryPolicy,
	Subscription,
	Topic,
	Worker,
	WorkerAlreadyStartedError,
	WorkerStopFailedError,
} from "../index";
import { OrderProbe } from "../test-support/order-probe";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { ThrowingProbe } from "../test-support/throwing-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { RecordingHandler } from "../testing/recording-handler";

const eventId = new EventId({ producer: "fixture", value: "event" });

describe(Worker, () => {
	const topic = new Topic("user.created");
	let broker: FakeBroker;
	let codec: JsonCodec;
	let clock: FakeClock;
	let probe: FakeProbe;
	let handler: RecordingHandler;

	beforeEach(() => {
		broker = new FakeBroker();
		codec = new JsonCodec({ allowPlainObjects: true });
		clock = new FakeClock();
		probe = new FakeProbe();
		handler = new RecordingHandler();
	});

	function worker(
		withProbe: Probe = probe,
		withConsumer: Consumer = broker,
	): Worker {
		return new Worker(withConsumer, broker, codec, clock, withProbe);
	}

	function subscription(
		overrides: {
			name?: string;
			handler?: EventHandler;
			maxAttempts?: number;
		} = {},
	): Subscription {
		return new Subscription({
			topic,
			name: overrides.name ?? "send-email",
			handler: overrides.handler ?? handler,
			retry: new RetryPolicy({ maxAttempts: overrides.maxAttempts ?? 5 }),
			delivery: DeliveryMode.Competing,
		});
	}

	function envelopeBytes(payload: unknown): Bytes {
		return new Envelope({
			id: eventId,
			dispatchedAt: new Date(0),
			payload: codec.encode(payload),
		}).toBytes();
	}

	describe("register", () => {
		it("rejects a second subscription with the same topic and name", () => {
			const w = worker();
			w.register(subscription({ name: "send-email" }));

			expect(() => w.register(subscription({ name: "send-email" }))).toThrow(
				DuplicateSubscriptionError,
			);
		});

		it("accepts subscriptions that differ in name", () => {
			const w = worker();
			w.register(subscription({ name: "one" }));

			expect(() => w.register(subscription({ name: "two" }))).not.toThrow();
		});
	});

	it("does not run the handler until a message is delivered", async () => {
		const sub = subscription();
		const w = worker();
		w.register(sub);
		await w.start();
		const dispatcher = new Dispatcher(broker, codec, new FakeClock(), probe, {
			producer: "fixture",
		});

		await dispatcher.dispatch(topic, { foo: "bar" });
		await dispatcher.dispatch(topic, { bar: "baz" });

		expect(handler.events).toHaveLength(0);
		expect(broker.published).toHaveLength(2);

		await broker.deliverFresh(sub, { id: "1", body: broker.published[0].body });
		await broker.deliverFresh(sub, { id: "1", body: broker.published[1].body });

		expect(handler.payloads()).toEqual([{ foo: "bar" }, { bar: "baz" }]);
		expect(handler.events[0].id).not.toBe(handler.events[1].id);
	});

	it.each([
		0,
		Number.MAX_SAFE_INTEGER + 1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		2.5,
	])("rejects an invalid count of %s", async (count) => {
		const sub = subscription();
		let receive: (msg: DeliveredMessage) => Promise<void> = async () => {
			throw new Error("delivery callback not registered");
		};
		const consumer: Consumer = {
			async prepare(_subscription, deliver) {
				receive = deliver;
				return {
					lifetime: new ConsumerLifetime(),
					async activate() {},
					async stop() {},
				};
			},
		};
		const w = worker(probe, consumer);
		w.register(sub);
		await w.start();

		const delivery = new FakeDeliveredMessage(
			topic,
			"7",
			envelopeBytes({}),
			count,
		);
		await receive(delivery);

		expect(delivery.nacked).toBe(true);
		expect(delivery.acked).toBe(false);
		expect(handler.events).toHaveLength(0);
		expect(broker.published).toHaveLength(0);
		expect(probe.failedCalls[0].error.name).toBe(InvalidDeliveryError.name);
	});

	it("fits the largest encoded payload and largest scoped identity in broadcast parking", async () => {
		const sub = new Subscription({
			topic,
			name: "send-email",
			handler,
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Broadcast,
		});
		const w = worker();
		w.register(sub);
		await w.start();
		const id = new EventId({
			producer: "\u0000".repeat(256),
			value: "\u0001".repeat(256),
		});
		const body = new Envelope({
			id,
			dispatchedAt: clock.now(),
			payload: new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff),
		}).toBytes();
		const delivery = await broker.redeliver(sub, {
			id: "position",
			body,
			count: 2,
		});

		const [parked] = broker.publishedTo(sub.parkingTopic("fake-instance"));
		expect(parked.body.byteLength).toBeLessThanOrEqual(MAX_PARKING_FRAME_BYTES);
		const original = DeadLetter.parse(parked.body);
		expect(original.originalId).toBe(id.key());
		expect(original.body).toEqual(body);
		expect(original.details).toEqual({
			source: { cause: "attempts-exhausted", eventId: id.key() },
			destination: sub.parkingTopic("fake-instance").key(),
			deliveryCount: 2,
			parkedAt: clock.now(),
		});
		expect(delivery.acked).toBe(true);
	});

	it("parks an exhausted malformed frame with broker provenance and no logical ID", async () => {
		const sub = subscription({ maxAttempts: 1 });
		const w = worker();
		w.register(sub);
		await w.start();
		const body = Uint8Array.of(2);

		const first = await broker.deliverFresh(sub, { id: "7", body });
		const exhausted = await broker.redeliver(sub, { id: "7", body, count: 2 });

		expect(first.nacked).toBe(true);
		expect(exhausted.acked).toBe(true);
		expect(handler.events).toHaveLength(0);
		const [record] = broker.publishedTo(sub.parkingTopic());
		const parked = DeadLetter.parse(record.body);
		expect(parked.originalId).toBeUndefined();
		expect(parked.details.source).toEqual({
			cause: "invalid-envelope",
			brokerId: "7",
		});
		expect(parked.body).toEqual(body);
	});

	it("refuses an exhausted west delivery offered to the east member", async () => {
		const sub = new Subscription({
			topic,
			name: "work",
			handler,
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Broadcast,
			instanceId: "east",
		});
		let receive!: (message: DeliveredMessage) => Promise<void>;
		const w = worker(probe, {
			async prepare(_sub, deliver) {
				receive = deliver;
				return {
					lifetime: new ConsumerLifetime(),
					async activate() {},
					async stop() {},
				};
			},
		});
		w.register(sub);
		await w.start();
		try {
			const crossed = new FakeDeliveredMessage(
				topic,
				"crossed",
				envelopeBytes({}),
				2,
				"west",
			);
			await receive(crossed);
			expect(crossed.nacked).toBe(true);
			expect(crossed.acked).toBe(false);
			expect(handler.events).toHaveLength(0);
			expect(broker.published).toHaveLength(0);
			expect(probe.failedCalls[0].error.name).toBe(InvalidDeliveryError.name);
		} finally {
			await w.stop();
		}
	});

	it("rejects a broadcast delivery with an empty instance identity", async () => {
		const receiver = new FakeBroker("");
		const sub = new Subscription({
			topic,
			name: "send-email",
			handler,
			retry: new RetryPolicy({ maxAttempts: 1 }),
			delivery: DeliveryMode.Broadcast,
		});
		const w = worker(probe, receiver);
		w.register(sub);
		await w.start();

		const msg = await receiver.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes({}),
		});

		expect(msg.nacked).toBe(true);
		expect(msg.acked).toBe(false);
		expect(handler.events).toHaveLength(0);
	});

	it("acks and reports a processed message on a fresh delivery", async () => {
		const sub = subscription();
		const w = worker();
		w.register(sub);
		await w.start();

		const msg = await broker.deliverFresh(sub, {
			id: "7",
			body: envelopeBytes({ ok: true }),
		});

		expect(handler.payloads()).toEqual([{ ok: true }]);
		expect(msg.acked).toBe(true);
		expect(msg.nacked).toBe(false);
		expect(probe.processedCalls).toHaveLength(1);
	});

	it("reports handler duration and end-to-end latency on a processed message", async () => {
		clock.set(new Date(1500));
		const timed: EventHandler = {
			async handle() {
				clock.advance(30);
			},
		};
		const sub = subscription({ handler: timed });
		const w = worker();
		w.register(sub);
		await w.start();
		const body = new Envelope({
			id: eventId,
			dispatchedAt: new Date(1000),
			payload: codec.encode({ x: 1 }),
		}).toBytes();

		await broker.deliverFresh(sub, { id: "1", body });

		expect(probe.processedCalls[0].timing).toEqual({
			handlerDurationMs: 30,
			endToEndLatencyMs: 530,
		});
	});

	it("builds the event from the envelope and the broker delivery count", async () => {
		const sub = subscription();
		const w = worker();
		w.register(sub);
		await w.start();
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");
		const body = new Envelope({
			id: eventId,
			dispatchedAt,
			payload: codec.encode({ a: 1 }),
		}).toBytes();

		await broker.deliverFresh(sub, { id: "42-0", body });

		const event = handler.events[0];
		expect(event.id).toBe(eventId.key());
		expect(event.deliveryCount).toBe(1);
		expect(event.dispatchedAt).toEqual(dispatchedAt);
		expect(event.topic.name).toBe("user.created");
		expect(event.payload).toEqual({ a: 1 });
	});

	it("nacks and reports failure when the handler throws", async () => {
		handler.shouldFail = true;
		const sub = subscription();
		const w = worker();
		w.register(sub);
		await w.start();

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes({ x: 1 }),
		});

		expect(msg.nacked).toBe(true);
		expect(msg.acked).toBe(false);
		expect(probe.failedCalls).toHaveLength(1);
		expect(probe.processedCalls).toHaveLength(0);
	});

	describe("attempt accounting", () => {
		it("attempts the handler on a fresh delivery even when maxAttempts is 1", async () => {
			const sub = subscription({ maxAttempts: 1 });
			const w = worker();
			w.register(sub);
			await w.start();

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(handler.events).toHaveLength(1);
			expect(msg.acked).toBe(true);
			expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(0);
		});

		it("dead-letters on the first redelivery when maxAttempts is 1", async () => {
			handler.shouldFail = true;
			const sub = subscription({ maxAttempts: 1 });
			const w = worker();
			w.register(sub);
			await w.start();
			const body = envelopeBytes({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });
			const dead = await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(handler.events).toHaveLength(1);
			expect(dead.acked).toBe(true);
			expect(dead.nacked).toBe(false);
			const dlq = broker.publishedTo(sub.parkingTopic());
			expect(dlq).toHaveLength(1);
			const parked = DeadLetter.parse(dlq[0].body);
			expect(parked.originalId).toBe(eventId.key());
			expect(parked.body).toEqual(body);
			expect(probe.deadLetteredCalls).toHaveLength(1);
		});

		it("attempts twice then dead-letters when maxAttempts is 2", async () => {
			handler.shouldFail = true;
			const sub = subscription({ maxAttempts: 2 });
			const w = worker();
			w.register(sub);
			await w.start();
			const body = envelopeBytes({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });
			await broker.redeliver(sub, { id: "1", body, count: 2 });
			const dead = await broker.redeliver(sub, { id: "1", body, count: 3 });

			expect(handler.events).toHaveLength(2);
			expect(dead.acked).toBe(true);
			expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(1);
		});

		it("re-attempts on redelivery and acks when the handler recovers", async () => {
			const sub = subscription({ maxAttempts: 3 });
			const w = worker();
			w.register(sub);
			await w.start();
			const body = envelopeBytes({ x: 1 });

			handler.shouldFail = true;
			const first = await broker.deliverFresh(sub, { id: "1", body });
			expect(first.nacked).toBe(true);

			handler.shouldFail = false;
			const second = await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(second.acked).toBe(true);
			expect(handler.events).toHaveLength(2);
			expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(0);
		});
	});

	it("processes each handler independently when one fails", async () => {
		const handlerOne = new RecordingHandler();
		const handlerTwo = new RecordingHandler();
		handlerTwo.shouldFail = true;
		const subOne = subscription({ name: "one", handler: handlerOne });
		const subTwo = subscription({ name: "two", handler: handlerTwo });
		const w = worker();
		w.register(subOne);
		w.register(subTwo);
		await w.start();
		const body = envelopeBytes({ foo: "bar" });

		const msgOne = await broker.deliverFresh(subOne, { id: "1", body });
		const msgTwo = await broker.deliverFresh(subTwo, { id: "1", body });

		expect(handlerOne.payloads()).toEqual([{ foo: "bar" }]);
		expect(handlerTwo.payloads()).toEqual([{ foo: "bar" }]);
		expect(msgOne.acked).toBe(true);
		expect(msgTwo.nacked).toBe(true);
		expect(msgTwo.acked).toBe(false);
	});

	describe("when the ack fails after a successful handler", () => {
		const ackError = new Error("ack rejected");

		it("reports ackFailed with the error and propagates it to the consumer", async () => {
			const sub = subscription();
			const w = worker();
			w.register(sub);
			await w.start();
			broker.failAcksWith(ackError);

			await expect(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({ x: 1 }) }),
			).rejects.toThrow(ackError);

			expect(handler.events).toHaveLength(1);
			expect(probe.ackFailedCalls).toHaveLength(1);
			expect(probe.ackFailedCalls[0].error).toEqual({
				name: ackError.name,
				message: ackError.message,
			});
			expect(probe.failedCalls).toHaveLength(0);
			expect(probe.processedCalls).toHaveLength(0);
		});

		it("reports ackFailed, not deadLettered, when the dead-letter ack fails", async () => {
			handler.shouldFail = true;
			const sub = subscription({ maxAttempts: 1 });
			const w = worker();
			w.register(sub);
			await w.start();
			const body = envelopeBytes({ x: 1 });
			await broker.deliverFresh(sub, { id: "1", body });
			broker.failAcksWith(ackError);

			await expect(
				broker.redeliver(sub, { id: "1", body, count: 2 }),
			).rejects.toThrow(ackError);

			expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(1);
			expect(probe.ackFailedCalls).toHaveLength(1);
			expect(probe.deadLetteredCalls).toHaveLength(0);
		});

		it("still propagates the ack failure when the probe throws", async () => {
			const sub = subscription();
			const w = worker(new ThrowingProbe());
			w.register(sub);
			await w.start();
			broker.failAcksWith(ackError);

			await expect(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({ x: 1 }) }),
			).rejects.toThrow(ackError);
		});
	});

	describe("when the probe throws", () => {
		it("still acks a processed message", async () => {
			const sub = subscription();
			const w = worker(new ThrowingProbe());
			w.register(sub);
			await w.start();

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(msg.acked).toBe(true);
			expect(handler.events).toHaveLength(1);
		});

		it("still nacks a failed message", async () => {
			handler.shouldFail = true;
			const sub = subscription();
			const w = worker(new ThrowingProbe());
			w.register(sub);
			await w.start();

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(msg.nacked).toBe(true);
		});

		it("still dead-letters and acks an exhausted message", async () => {
			handler.shouldFail = true;
			const sub = subscription({ maxAttempts: 1 });
			const w = worker(new ThrowingProbe());
			w.register(sub);
			await w.start();
			const body = envelopeBytes({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });
			const dead = await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(dead.acked).toBe(true);
			expect(broker.publishedTo(sub.parkingTopic())).toHaveLength(1);
		});
	});

	it("preserves the failed delivery and its bytes for redelivery when a probe attempts to settle or overwrite it", async () => {
		const observer = Object.assign(new FakeProbe(), {
			failed(_sub: unknown, msg: object) {
				Reflect.get(msg, "ack")?.call(msg);
				Reflect.get(msg, "body")?.fill(0);
			},
		});
		const sub = subscription();
		const w = worker(observer);
		w.register(sub);
		await w.start();
		const body = envelopeBytes("original payload");
		handler.shouldFail = true;

		const first = await broker.deliverFresh(sub, { id: "1", body });
		handler.shouldFail = false;
		const second = await broker.redeliver(sub, { id: "1", body, count: 2 });

		expect(first.acked).toBe(false);
		expect(first.nacked).toBe(true);
		expect(second.acked).toBe(true);
		expect(handler.payloads()).toEqual([
			"original payload",
			"original payload",
		]);
	});

	describe("reports to the probe only after the broker side-effect", () => {
		it("acks before reporting a processed message", async () => {
			const order = new OrderProbe();
			const sub = subscription();
			const w = worker(order, order.observe(broker));
			w.register(sub);
			await w.start();

			await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "processed", acked: true, nacked: false },
			]);
		});

		it("nacks before reporting a failure", async () => {
			handler.shouldFail = true;
			const order = new OrderProbe();
			const sub = subscription();
			const w = worker(order, order.observe(broker));
			w.register(sub);
			await w.start();

			await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: true },
			]);
		});

		it("reports ackFailed without a nack when the ack fails", async () => {
			const order = new OrderProbe();
			const sub = subscription();
			const w = worker(order, order.observe(broker));
			w.register(sub);
			await w.start();
			broker.failAcksWith(new Error("ack rejected"));

			await expect(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({ x: 1 }) }),
			).rejects.toThrow();

			expect(order.calls).toEqual([
				{ call: "ackFailed", acked: false, nacked: false },
			]);
		});

		it("acks before reporting a dead-letter", async () => {
			handler.shouldFail = true;
			const order = new OrderProbe();
			const sub = subscription({ maxAttempts: 1 });
			const w = worker(order, order.observe(broker));
			w.register(sub);
			await w.start();
			const body = envelopeBytes({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });
			await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: true },
				{ call: "deadLettered", acked: true, nacked: false },
			]);
		});
	});

	describe("start", () => {
		it("rejects a second start", async () => {
			const w = worker();
			w.register(subscription());
			await w.start();

			await expect(w.start()).rejects.toThrow(WorkerAlreadyStartedError);
		});

		it("rejects registration after start", async () => {
			const w = worker();
			w.register(subscription({ name: "one" }));
			await w.start();

			expect(() => w.register(subscription({ name: "two" }))).toThrow(
				WorkerAlreadyStartedError,
			);
		});
	});

	it("delivers a non-UTF-8 payload through the codec unchanged", async () => {
		const rawCodec = new RawBytesCodec();
		const raw = new Uint8Array([0xff, 0xfe, 0x00, 0x10, 0x7f]);
		const sub = subscription();
		const w = new Worker(broker, broker, rawCodec, clock, probe);
		w.register(sub);
		await w.start();
		const body = new Envelope({
			id: eventId,
			dispatchedAt: new Date(0),
			payload: rawCodec.encode(raw),
		}).toBytes();

		await broker.deliverFresh(sub, { id: "1", body });

		expect(handler.events[0].payload).toEqual(raw);
	});

	it("stops delivering after stop", async () => {
		const sub = subscription();
		const w = worker();
		w.register(sub);
		await w.start();
		await w.stop();

		await expect(
			broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
		).rejects.toThrow();
	});

	describe("when consumers fail to stop", () => {
		const first = new Error("first stop failed");
		const third = new Error("third stop failed");
		const failing = (error: Error) => async () => {
			throw error;
		};
		const stopFailure = (subscription: string, cause: Error) => ({
			name: "ConsumerStopFailedError",
			topic: topic.name,
			subscription,
			cause,
		});

		it("still stops every other consumer and rejects with every cause", async () => {
			const subs = ["first", "second", "third"].map((name) =>
				subscription({ name }),
			);
			const consumer = new StopOverridingConsumer(
				broker,
				new Map([
					["first", failing(first)],
					["third", failing(third)],
				]),
			);
			const w = worker(probe, consumer);
			for (const sub of subs) w.register(sub);
			await w.start();

			const stopping = w.stop();

			await expect(stopping).rejects.toThrow(WorkerStopFailedError);
			await expect(stopping).rejects.toMatchObject({
				errors: [stopFailure("first", first), stopFailure("third", third)],
			});
			await expect(
				broker.deliverFresh(subs[1], { id: "1", body: envelopeBytes({}) }),
			).rejects.toThrow("is stopped");
		});

		it("rejects when a single consumer fails to stop", async () => {
			const consumer = new StopOverridingConsumer(
				broker,
				new Map([["first", failing(first)]]),
			);
			const w = worker(probe, consumer);
			w.register(subscription({ name: "first" }));
			await w.start();

			await expect(w.stop()).rejects.toMatchObject({
				errors: [stopFailure("first", first)],
			});
		});

		it("stops the other consumers while one stop never settles", async () => {
			const subs = ["first", "second"].map((name) => subscription({ name }));
			const consumer = new StopOverridingConsumer(
				broker,
				new Map([["first", () => new Promise<void>(() => {})]]),
			);
			const w = worker(probe, consumer);
			for (const sub of subs) w.register(sub);
			await w.start();

			void w.stop();

			await expect(
				broker.deliverFresh(subs[1], { id: "1", body: envelopeBytes({}) }),
			).rejects.toThrow("is stopped");
		});
	});
});

class StopOverridingConsumer implements Consumer {
	constructor(
		private readonly inner: Consumer,
		private readonly stops: ReadonlyMap<string, () => Promise<void>>,
	) {}

	async prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		const running = await this.inner.prepare(sub, deliver);
		const stop = this.stops.get(sub.name);
		if (!stop) return running;

		return {
			lifetime: running.lifetime,
			activate: () => running.activate(),
			stop,
		};
	}
}
