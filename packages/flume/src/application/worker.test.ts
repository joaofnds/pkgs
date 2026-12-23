import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DeadLetter } from "../domain/dead-letter";
import { Envelope } from "../domain/envelope";
import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PAYLOAD_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	VERSION,
} from "../domain/envelope-format";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
} from "../domain/frame-limits";
import { PermanentFailure } from "../domain/permanent-failure";
import { DEFAULT_LEASE_MS } from "../domain/subscription";
import {
	type Bytes,
	type Clock,
	type Codec,
	type Consumer,
	ConsumerLifetime,
	type ConsumerTerms,
	type DeliveredMessage,
	DeliveryMode,
	DuplicateSubscriptionError,
	type EventHandler,
	EventId,
	InvalidDeliveryError,
	JsonCodec,
	type PreparedConsumer,
	type Probe,
	RetryPolicy,
	SettlementUnconfirmedError,
	Subscription,
	Topic,
	TopologyReadRefusedError,
	WorkerAlreadyStartedError,
	WorkerStopFailedError,
} from "../index";
import { Random } from "../ports/random";
import { anError } from "../test-support/an-error";
import { advanceInSteps } from "../test-support/clock-steps";
import { nextTurn, settlesWithinATurn } from "../test-support/event-loop-turn";
import { OrderProbe } from "../test-support/order-probe";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { rejectionOf } from "../test-support/rejection-of";
import { SlowProbe } from "../test-support/slow-probe";
import { unsettlingBinding } from "../test-support/unsettling-binding";
import { UNSWEPT_TOPICS } from "../test-support/unswept-topics";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import {
	FakeDeliveredMessage,
	type FakeDelivery,
} from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { ThrowingProbe } from "../testing/throwing-probe";
import { ConsumerStopFailedError } from "./consumer-stop-failed-error";
import { DeadlineExceededError } from "./deadline-exceeded-error";
import { DeclaredTopics } from "./declared-topics";
import { Dispatcher } from "./dispatcher";
import { ServerClock } from "./server-clock";
import { Worker } from "./worker";

const utf8 = new TextEncoder();

const eventId = new EventId({ producer: "fixture", value: "event" });

function caught(operation: Promise<unknown>): Promise<unknown> {
	return operation.then(
		() => undefined,
		(error: unknown) => error,
	);
}

class CapturingConsumer implements Consumer {
	readonly delivered: FakeDeliveredMessage[] = [];

	constructor(private readonly inner: Consumer) {}

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, terms, (msg) => {
			if (msg instanceof FakeDeliveredMessage) this.delivered.push(msg);

			return deliver(msg);
		});
	}
}

class TermsRecordingConsumer implements Consumer {
	readonly prepared: ConsumerTerms[] = [];

	constructor(private readonly inner: Consumer) {}

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		this.prepared.push(terms);

		return this.inner.prepare(sub, terms, deliver);
	}
}

class CallbackConsumer implements Consumer {
	private deliver?: (msg: DeliveredMessage) => Promise<void>;

	async prepare(
		_sub: Subscription,
		_terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		this.deliver = deliver;
		return {
			lifetime: new ConsumerLifetime(),
			async activate() {},
			async stop() {},
		};
	}

	receive(msg: DeliveredMessage): Promise<void> {
		if (!this.deliver) throw new Error("consumer has not been prepared");

		return this.deliver(msg);
	}
}

class StopOverridingConsumer implements Consumer {
	constructor(
		private readonly inner: Consumer,
		private readonly stops: ReadonlyMap<string, () => Promise<void>>,
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		const running = await this.inner.prepare(sub, terms, deliver);
		const stop = this.stops.get(sub.name);
		if (!stop) return running;

		return {
			lifetime: running.lifetime,
			activate: () => running.activate(),
			stop,
		};
	}
}

function oversizedFrame(): Uint8Array {
	const identity = new TextEncoder().encode("pe");
	const headerLength = FIXED_HEADER_BYTES + identity.length;
	const payloadLength = MAX_LIVE_FRAME_BYTES - headerLength + 1;
	const frame = new Uint8Array(headerLength + payloadLength);
	const view = new DataView(frame.buffer);
	view.setUint8(0, VERSION);
	view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
	view.setUint16(PRODUCER_LENGTH_OFFSET, 1);
	view.setUint16(ID_LENGTH_OFFSET, 1);
	view.setUint16(PAYLOAD_LENGTH_OFFSET, payloadLength);
	frame.set(identity, FIXED_HEADER_BYTES);
	return frame;
}

const INSTANCE = "0000000000000001";
const PARKED = { acked: false, nacked: false, parked: true };
const PENDING = { acked: false, nacked: false, parked: false };

function settlementOf(delivery: FakeDeliveredMessage) {
	return {
		acked: delivery.acked,
		nacked: delivery.nacked,
		parked: delivery.parked !== undefined,
	};
}

describe(Worker, () => {
	const topic = new Topic("user.created");
	const midJitter = 0.5;
	let broker: FakeBroker;
	let codec: JsonCodec;
	let clock: FakeClock;
	let probe: FakeProbe;
	let handler: RecordingHandler;
	let workers: Worker[];

	beforeEach(async () => {
		codec = new JsonCodec();
		clock = new FakeClock();
		broker = new FakeServer().connect({
			id: INSTANCE,
			clock,
			random: new FakeRandom(midJitter),
		});
		await broker.connect(new AbortController().signal);
		probe = new FakeProbe();
		handler = new RecordingHandler();
		workers = [];
	});

	afterEach(async () => {
		await Promise.allSettled(workers.map((w) => w.stop(AbortSignal.abort())));
	});

	function worker(
		props: {
			probe?: Probe;
			consumer?: Consumer;
			codec?: Codec;
			clock?: Clock;
			random?: Random;
		} = {},
	): Worker {
		const w = new Worker({
			consumer: props.consumer ?? broker,
			codec: props.codec ?? codec,
			clock: props.clock ?? clock,
			serverClock: new ServerClock(broker.topology, clock),
			random: props.random ?? new FakeRandom(midJitter),
			probe: props.probe ?? probe,
			lost: () => {},
		});
		workers.push(w);
		return w;
	}

	async function running(
		sub: Subscription,
		props: Parameters<typeof worker>[0] = {},
	): Promise<Worker> {
		const w = worker(props);
		w.register(sub);
		await w.start();
		return w;
	}

	function subscription(
		overrides: {
			name?: string;
			handler?: EventHandler;
			maxAttempts?: number;
			delivery?: DeliveryMode;
			leaseMs?: number;
			handlerDeadlineMs?: number;
		} = {},
	): Subscription {
		return new Subscription({
			topic,
			namespace: "billing",
			name: overrides.name ?? "send-email",
			handler: overrides.handler ?? handler,
			retry: new RetryPolicy({ maxAttempts: overrides.maxAttempts ?? 5 }),
			delivery: overrides.delivery ?? DeliveryMode.Competing,
			leaseMs: overrides.leaseMs,
			handlerDeadlineMs: overrides.handlerDeadlineMs,
		});
	}

	function envelopeBytes(payload: unknown): Bytes {
		return new Envelope({
			id: eventId,
			dispatchedAt: new Date(0),
			payload: utf8.encode(JSON.stringify(payload)),
		}).toBytes();
	}

	function parkedRecord(sub: Subscription): DeadLetter {
		return DeadLetter.parse(broker.publishedTo(sub.parkingAddress())[0].body);
	}

	describe("register", () => {
		it("rejects a second subscription with the same topic and name", () => {
			const w = worker();
			w.register(subscription({ name: "send-email" }));

			expect(() => w.register(subscription({ name: "send-email" }))).toThrow(
				anError(DuplicateSubscriptionError, {
					topic: "user.created",
					namespace: "billing",
					subscription: "send-email",
				}),
			);
		});

		it("accepts subscriptions that differ in name", () => {
			const w = worker();
			w.register(subscription({ name: "one" }));

			const health = w.register(subscription({ name: "two" }));

			expect(health.identity).toMatchObject({ name: "two" });
		});
	});

	describe("with dispatched events", () => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = subscription();
			await running(sub);
			const topics = new DeclaredTopics(broker.topology, clock, UNSWEPT_TOPICS);
			topics.add(topic);
			const dispatcher = new Dispatcher({
				publisher: broker,
				topics,
				codec,
				clock: new FakeClock(),
				random: new FakeRandom(),
				probe,
				producer: "fixture",
			});
			await dispatcher.dispatch(topic, { foo: "bar" });
			await dispatcher.dispatch(topic, { bar: "baz" });
		});

		it("hands each delivered event to the handler", async () => {
			await broker.idle();

			expect(handler.payloads()).toEqual([{ foo: "bar" }, { bar: "baz" }]);
		});

		it("hands the handler each event's own id", async () => {
			await broker.idle();

			expect(handler.events[0].id).not.toBe(handler.events[1].id);
		});
	});

	describe.each([
		0,
		Number.MAX_SAFE_INTEGER + 1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
		2.5,
	])("with a delivery count of %p", (count) => {
		let delivery: FakeDeliveredMessage;

		beforeEach(async () => {
			const consumer = new CallbackConsumer();
			await running(subscription(), { consumer });
			delivery = new FakeDeliveredMessage({
				topic,
				id: "7",
				body: envelopeBytes({}),
				deliveryCount: count,
				storedAtMs: clock.now().getTime(),
				route: "topic",
			});

			await consumer.receive(delivery);
		});

		it("hands the delivery back", () => {
			expect(delivery).toMatchObject({
				nacked: true,
				acked: false,
				parked: undefined,
			});
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});

		it("reports the delivery invalid", () => {
			expect(probe.failedCalls[0].error.name).toBe(InvalidDeliveryError.name);
		});
	});

	it("holds the delivery's slot until the broker settles its acknowledgement", async () => {
		const consumer = new CallbackConsumer();
		await running(subscription(), { consumer });
		const reply = Promise.withResolvers<void>();
		const delivery = new (class extends FakeDeliveredMessage {
			override async ack(): Promise<void> {
				await reply.promise;
				await super.ack();
			}
		})({
			topic,
			id: "7",
			body: envelopeBytes({}),
			deliveryCount: 1,
			storedAtMs: clock.now().getTime(),
			route: "topic",
		});
		const handled = consumer.receive(delivery);

		const settledBeforeReply = await settlesWithinATurn(handled);
		reply.resolve();
		await handled;

		expect([settledBeforeReply, delivery.acked]).toEqual([false, true]);
	});

	describe("when a broadcast delivery cannot run again", () => {
		const permanent: EventHandler = {
			handle(): Promise<void> {
				throw new PermanentFailure("account closed");
			},
		};
		const failing: EventHandler = {
			handle(): Promise<void> {
				throw new Error("charge declined");
			},
		};

		const fresh = (sub: Subscription, body: Bytes) =>
			broker.deliverFresh(sub, { id: "1", body });
		const second = (sub: Subscription, body: Bytes) =>
			broker.redeliver(sub, { id: "1", body, count: 2 });

		it.each([
			{
				failure: "a permanent failure",
				overrides: { handler: permanent },
				deliver: fresh,
				frame: () => envelopeBytes({}),
				cause: "permanent-failure",
			},
			{
				failure: "an exhausting failure",
				overrides: { handler: failing, maxAttempts: 1 },
				deliver: fresh,
				frame: () => envelopeBytes({}),
				cause: "exhausted",
			},
			{
				failure: "a count past its limit",
				overrides: { maxAttempts: 1 },
				deliver: second,
				frame: () => envelopeBytes({}),
				cause: "delivery-limit",
			},
			{
				failure: "a malformed frame",
				overrides: {},
				deliver: fresh,
				frame: () => Uint8Array.of(3),
				cause: "invalid-envelope",
			},
			{
				failure: "a frame of an unsupported version",
				overrides: {},
				deliver: fresh,
				frame: () => Uint8Array.of(2),
				cause: "unsupported-envelope-version",
			},
		] as const)(
			"drops it after $failure, acknowledges it and counts it",
			async ({ overrides, deliver, frame, cause }) => {
				const sub = subscription({
					...overrides,
					delivery: DeliveryMode.Broadcast,
				});
				const w = await running(sub);

				const delivery = await deliver(sub, frame());

				expect({
					settlement: settlementOf(delivery),
					parkedRecords: broker.publishedTo(sub.parkingAddress()),
					dropped: probe.droppedCalls.map((call) => call.cause),
					counted: w.status().subscriptions.map((s) => s.dropped),
				}).toEqual({
					settlement: { acked: true, nacked: false, parked: false },
					parkedRecords: [],
					dropped: [cause],
					counted: [1],
				});
			},
		);
	});

	describe("when a broadcast delivery fails", () => {
		const FIRST_DELAY_MS = 750;

		function broadcast(maxAttempts: number): Subscription {
			return subscription({ maxAttempts, delivery: DeliveryMode.Broadcast });
		}

		it("runs it again in place after the retry delay and acknowledges it", async () => {
			const sub = broadcast(3);
			await running(sub);
			handler.shouldFail = true;
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await nextTurn();
			handler.shouldFail = false;

			await advanceInSteps(clock, { steps: 1, stepMs: FIRST_DELAY_MS });
			const delivery = await delivering;

			expect({
				attempts: handler.events.map((event) => event.deliveryCount),
				settlement: settlementOf(delivery),
			}).toEqual({
				attempts: [1, 2],
				settlement: { acked: true, nacked: false, parked: false },
			});
		});

		it("waits the whole retry delay before running it again", async () => {
			const sub = broadcast(3);
			await running(sub);
			handler.shouldFail = true;
			void caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);
			await nextTurn();

			await advanceInSteps(clock, { steps: 1, stepMs: FIRST_DELAY_MS - 1 });

			expect(handler.events).toHaveLength(1);
		});

		it("extends its lease while it waits out the retry delay", async () => {
			const sub = subscription({
				maxAttempts: 5,
				delivery: DeliveryMode.Broadcast,
				leaseMs: 6_000,
			});
			const capture = new CapturingConsumer(broker);
			await running(sub, { consumer: capture });
			handler.shouldFail = true;
			void caught(
				broker.redeliver(sub, { id: "1", body: envelopeBytes({}), count: 3 }),
			);
			await nextTurn();

			await advanceInSteps(clock, { steps: 2, stepMs: 1_100 });

			expect({
				attempts: handler.events.length,
				extensions: capture.delivered.map((msg) => msg.extensions),
			}).toEqual({ attempts: 1, extensions: [1] });
		});

		it("extends its lease every third of it across short runs and retry delays", async () => {
			const sub = subscription({
				maxAttempts: 5,
				delivery: DeliveryMode.Broadcast,
				leaseMs: 6_000,
			});
			const capture = new CapturingConsumer(broker);
			await running(sub, { consumer: capture });
			handler.shouldFail = true;
			void caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);
			await nextTurn();

			await advanceInSteps(clock, { steps: 9, stepMs: 250 });

			expect({
				attempts: handler.events.length,
				extensions: capture.delivered.map((msg) => msg.extensions),
			}).toEqual({ attempts: 3, extensions: [1] });
		});

		it("extends its lease at once when its handler overran the deadline and a third of the lease", async () => {
			const overran = Promise.withResolvers<void>();
			const sub = subscription({
				delivery: DeliveryMode.Broadcast,
				leaseMs: 6_000,
				handlerDeadlineMs: 1_000,
				handler: { handle: () => overran.promise },
			});
			const capture = new CapturingConsumer(broker);
			await running(sub, { consumer: capture });
			void caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);
			await advanceInSteps(clock, { steps: 5, stepMs: 1_000 });

			overran.resolve();
			await nextTurn();
			await advanceInSteps(clock, { steps: 1, stepMs: 0 });

			expect(capture.delivered.map((msg) => msg.extensions)).toEqual([1]);
		});

		it("runs it no more once the worker stops during the retry delay", async () => {
			const sub = broadcast(3);
			const w = await running(sub);
			handler.shouldFail = true;
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await nextTurn();

			await w.stop(AbortSignal.abort());
			await caught(delivering);
			await advanceInSteps(clock, { steps: 1, stepMs: FIRST_DELAY_MS });

			expect(handler.events).toHaveLength(1);
		});

		it("drops it as stopped once the cutoff passes during the retry delay", async () => {
			const sub = broadcast(3);
			const w = await running(sub);
			handler.shouldFail = true;
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await nextTurn();

			await w.stop(AbortSignal.abort());
			const delivery = await delivering;

			expect({
				attempts: handler.events.length,
				settlement: settlementOf(delivery),
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: w.status().subscriptions.map((s) => s.dropped),
			}).toEqual({
				attempts: 1,
				settlement: { acked: true, nacked: false, parked: false },
				dropped: ["stopped"],
				counted: [1],
			});
		});

		it("lets go of it at once when its subscription ends during the retry delay", async () => {
			const sub = broadcast(3);
			const w = await running(sub);
			handler.shouldFail = true;
			const delivering = caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);
			await nextTurn();

			w.refuse(sub, new TopologyReadRefusedError("permission"));

			expect(await settlesWithinATurn(delivering)).toBe(true);
			expect(handler.events).toHaveLength(1);
		});

		it("drops it as exhausted once its last attempt in place fails", async () => {
			const sub = broadcast(2);
			const w = await running(sub);
			handler.shouldFail = true;
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await nextTurn();

			await advanceInSteps(clock, { steps: 1, stepMs: FIRST_DELAY_MS });
			const delivery = await delivering;

			expect({
				attempts: handler.events.length,
				settlement: settlementOf(delivery),
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: w.status().subscriptions.map((s) => s.dropped),
			}).toEqual({
				attempts: 2,
				settlement: { acked: true, nacked: false, parked: false },
				dropped: ["exhausted"],
				counted: [1],
			});
		});
	});

	describe("when a message is redelivered while its handler still runs", () => {
		let release: PromiseWithResolvers<void>;
		let entered: PromiseWithResolvers<void>;
		let runs: number;

		beforeEach(() => {
			release = Promise.withResolvers<void>();
			entered = Promise.withResolvers<void>();
			runs = 0;
		});

		afterEach(() => {
			release.resolve();
		});

		function heldUntilReleased(delivery: DeliveryMode): Subscription {
			return subscription({
				delivery,
				handler: {
					async handle() {
						runs++;
						entered.resolve();
						await release.promise;
					},
				},
			});
		}

		it("sets a broadcast redelivery aside and acknowledges it once the running handler succeeds", async () => {
			const sub = heldUntilReleased(DeliveryMode.Broadcast);
			await running(sub);
			const first = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await entered.promise;

			const redelivery = await broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({}),
				count: 2,
			});
			release.resolve();

			expect({
				runs,
				first: settlementOf(await first),
				redelivery: settlementOf(redelivery),
			}).toEqual({
				runs: 1,
				first: { acked: false, nacked: false, parked: false },
				redelivery: { acked: true, nacked: false, parked: false },
			});
		});

		it("runs a broadcast redelivery that arrives after the first run settled", async () => {
			const sub = heldUntilReleased(DeliveryMode.Broadcast);
			await running(sub);
			release.resolve();
			await broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });

			const redelivery = await broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({}),
				count: 2,
			});

			expect({ runs, redelivery: settlementOf(redelivery) }).toEqual({
				runs: 2,
				redelivery: { acked: true, nacked: false, parked: false },
			});
		});

		it("runs a competing redelivery while the first run still runs", async () => {
			const sub = heldUntilReleased(DeliveryMode.Competing);
			await running(sub);
			const first = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await entered.promise;

			const redelivery = broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({}),
				count: 2,
			});
			await nextTurn();
			release.resolve();
			await Promise.all([first, redelivery]);

			expect(runs).toBe(2);
		});
	});

	describe("when a malformed frame is redelivered", () => {
		const body = Uint8Array.of(3);
		let sub: Subscription;
		let redelivered: FakeDeliveredMessage;

		beforeEach(async () => {
			sub = subscription({ maxAttempts: 1 });
			await running(sub);

			redelivered = await broker.redeliver(sub, { id: "7", body, count: 2 });
		});

		it("parks it with its broker id and no logical ID", () => {
			const parked = parkedRecord(sub);

			expect(parked.eventId).toBeUndefined();
			expect(parked.details.source).toEqual({
				cause: "invalid-envelope",
				brokerId: "7",
			});
			expect(parked.body).toEqual(body);
		});

		it("settles it through the park alone", () => {
			expect(settlementOf(redelivered)).toEqual(PARKED);
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});
	});

	describe("when the adapter marks a native record invalid", () => {
		let sub: Subscription;
		let body: Bytes;
		let delivery: FakeDeliveredMessage;

		beforeEach(async () => {
			sub = subscription();
			const invalidFrame: DeliveredMessage["invalidFrame"] = {
				cause: new Error("native message exceeds live frame limit"),
			};
			const consumer: Consumer = {
				prepare: (binding, lease, deliver) =>
					broker.prepare(binding, lease, (msg) =>
						deliver(Object.assign(msg, { invalidFrame })),
					),
			};
			await running(sub, { consumer });
			body = envelopeBytes({ x: 1 });

			delivery = await broker.deliverFresh(sub, { id: "619", body });
		});

		it("parks its native bytes under its broker id", () => {
			const parked = parkedRecord(sub);

			expect(parked.body).toEqual(body);
			expect(parked.eventId).toBeUndefined();
			expect(parked.details).toMatchObject({
				source: {
					cause: "invalid-envelope",
					brokerId: "619",
				},
				destination: sub.parkingAddress(),
				deliveryCount: 1,
			});
		});

		it("settles it through the park alone", () => {
			expect(settlementOf(delivery)).toEqual(PARKED);
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});
	});

	describe("when a delayed nack is refused", () => {
		const refusal = new Error("nack unconfirmed");
		let sub: Subscription;

		beforeEach(async () => {
			sub = subscription({
				handler: {
					async handle() {
						throw new Error("retryable failure");
					},
				},
			});
			const consumer: Consumer = {
				prepare: (binding, lease, deliver) =>
					broker.prepare(binding, lease, (msg) =>
						deliver(
							Object.assign(msg, {
								async nack() {
									throw refusal;
								},
							}),
						),
					),
			};
			await running(sub, { consumer });
		});

		it("propagates the refusal to the consumer", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});

			expect(await rejectionOf(delivering)).toBe(refusal);
		});

		it("attributes the refusal separately from the handler error that triggered it", async () => {
			await caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);

			expect(probe.failedCalls[0]).toMatchObject({
				msg: { stage: "handler", handlerInvoked: true },
				error: { message: "retryable failure" },
			});
			expect(probe.ackFailedCalls[0]).toMatchObject({
				msg: { stage: "nack", handlerInvoked: true },
				error: { message: "nack unconfirmed" },
			});
			expect(probe.handledCalls).toHaveLength(0);
		});
	});

	it.each(["", "fake-instance", "0123456789ABCDEF", "0123456789abcdef0"])(
		"rejects a broadcast delivery with the instance id %p",
		async (instanceId) => {
			const receiver = new FakeServer().connect({
				id: instanceId,
				clock,
				random: new FakeRandom(),
			});
			await receiver.connect(new AbortController().signal);
			const sub = subscription({
				maxAttempts: 1,
				delivery: DeliveryMode.Broadcast,
			});
			await running(sub, { consumer: receiver });

			const delivering = receiver.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});

			expect(await rejectionOf(delivering)).toEqual(
				anError(InvalidDeliveryError, { field: "instanceId" }),
			);
			expect(handler.events).toHaveLength(0);
		},
	);

	describe("when a fresh delivery is processed", () => {
		let msg: FakeDeliveredMessage;

		beforeEach(async () => {
			const sub = subscription();
			await running(sub);

			msg = await broker.deliverFresh(sub, {
				id: "7",
				body: envelopeBytes({ ok: true }),
			});
		});

		it("acks it", () => {
			expect(msg.acked).toBe(true);
			expect(msg.nacked).toBe(false);
		});

		it("reports it handled", () => {
			expect(probe.handledCalls).toHaveLength(1);
		});
	});

	it("reports handler duration and end-to-end latency on a handled message", async () => {
		clock.set(new Date(1500));
		const sub = subscription({
			handler: {
				async handle() {
					clock.advance(30);
				},
			},
		});
		await running(sub);
		const body = new Envelope({
			id: eventId,
			dispatchedAt: new Date(1000),
			payload: utf8.encode(JSON.stringify({ x: 1 })),
		}).toBytes();

		await broker.deliverFresh(sub, { id: "1", body });

		expect(probe.handledCalls[0].timing).toEqual({
			handlerDurationMs: 30,
			endToEndLatencyMs: 530,
		});
	});

	it("keeps monotonic handler time when the producer-relative wall clock jumps back", async () => {
		const sub = subscription({
			handler: {
				async handle() {
					clock.advance(17);
					clock.set(new Date(-300));
				},
			},
		});
		await running(sub);

		await broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });

		expect(probe.handledCalls[0].timing).toEqual({
			handlerDurationMs: 17,
			endToEndLatencyMs: -300,
		});
	});

	it("preserves the original dispatch timestamp when the handler modifies its event", async () => {
		const sub = subscription({
			handler: {
				async handle(event) {
					event.dispatchedAt.setTime(9000);
				},
			},
		});
		await running(sub);
		clock.set(new Date(1000));

		await broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });

		expect(probe.handledCalls[0].timing.endToEndLatencyMs).toBe(1000);
	});

	describe("when decoding synchronously stops the worker", () => {
		let sub: Subscription;
		let consumer: CapturingConsumer;
		let w: Worker;

		beforeEach(async () => {
			sub = subscription();
			consumer = new CapturingConsumer(broker);
			w = worker({
				consumer,
				codec: {
					decode() {
						void w.stop(AbortSignal.abort());
						return "decoded";
					},
				},
			});
			w.register(sub);
			await w.start();
		});

		it("rejects the delivery with an abort", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});

			expect(await rejectionOf(delivering)).toEqual(
				anError(DOMException, { name: "AbortError" }),
			);
		});

		it("keeps the original pending", async () => {
			await caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);

			await w.ended;

			expect(consumer.delivered).toMatchObject([
				{ acked: false, nacked: false, parked: undefined },
			]);
		});

		it("never invokes the handler", async () => {
			await caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);

			await w.ended;

			expect(handler.events).toHaveLength(0);
			expect(probe.handledCalls).toHaveLength(0);
		});

		it("reports an admission failure", async () => {
			await caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);

			await w.ended;

			expect(probe.failedCalls[0].msg).toMatchObject({
				stage: "admission",
				handlerInvoked: false,
				deliveryCount: 1,
			});
		});
	});

	describe("when the prepared consumer ends during decode", () => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = subscription();
			const lifetime = new ConsumerLifetime();
			const consumer: Consumer = {
				async prepare(binding, lease, deliver) {
					const prepared = await broker.prepare(binding, lease, deliver);
					return { ...prepared, lifetime };
				},
			};
			await running(sub, {
				consumer,
				codec: {
					decode() {
						lifetime.stop();
						return "decoded";
					},
				},
			});
		});

		it("rejects the delivery with an abort", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});

			expect(await rejectionOf(delivering)).toEqual(
				anError(DOMException, { name: "AbortError" }),
			);
		});

		it("refuses handler entry", async () => {
			await caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);

			expect(handler.events).toHaveLength(0);
		});

		it("reports an admission failure", async () => {
			await caught(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);

			expect(probe.failedCalls[0].msg).toMatchObject({
				stage: "admission",
				handlerInvoked: false,
			});
		});
	});

	it("acknowledges a delivery whose handler resolves with any value", async () => {
		const sub = subscription({
			handler: { handle: () => Promise.resolve("cut") as Promise<never> },
		});
		await running(sub);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes({}),
		});

		expect(settlementOf(msg)).toEqual({
			acked: true,
			nacked: false,
			parked: false,
		});
	});

	describe("when a delivery arrives as the stop begins", () => {
		async function arrivingAtStop(
			sub: Subscription,
			arrival: Partial<FakeDelivery> = {},
		) {
			const consumer = new CallbackConsumer();
			const w = await running(sub, { consumer });
			const delivery = new FakeDeliveredMessage({
				topic,
				id: "7",
				body: envelopeBytes({}),
				deliveryCount: 1,
				storedAtMs: clock.now().getTime(),
				route: "topic",
				...arrival,
			});
			void w.stop(new AbortController().signal);
			return { consumer, delivery };
		}

		it("hands a competing delivery back at once", async () => {
			const { consumer, delivery } = await arrivingAtStop(subscription());

			await consumer.receive(delivery);

			expect(delivery).toMatchObject({
				acked: false,
				nacked: true,
				retryDelayMs: undefined,
			});
		});

		it("never runs the handler", async () => {
			const { consumer, delivery } = await arrivingAtStop(subscription());

			await consumer.receive(delivery);

			expect(handler.events).toEqual([]);
		});

		it("leaves a broadcast delivery, which only this instance reads", async () => {
			const { consumer, delivery } = await arrivingAtStop(
				subscription({ delivery: DeliveryMode.Broadcast }),
				{ instanceId: INSTANCE },
			);

			await consumer.receive(delivery);

			expect(settlementOf(delivery)).toEqual({
				acked: false,
				nacked: false,
				parked: false,
			});
		});

		it("reports a hand-back the broker refuses", async () => {
			const { consumer, delivery } = await arrivingAtStop(subscription(), {
				binding: unsettlingBinding,
			});

			await consumer.receive(delivery);

			expect(probe.ackFailedCalls).toMatchObject([
				{
					msg: { stage: "nack", handlerInvoked: false },
					error: { name: SettlementUnconfirmedError.name },
				},
			]);
		});
	});

	it("hands back a delivery that arrives once its subscription was refused", async () => {
		const consumer = new CallbackConsumer();
		const sub = subscription();
		const w = await running(sub, { consumer });
		const delivery = new FakeDeliveredMessage({
			topic,
			id: "7",
			body: envelopeBytes({}),
			deliveryCount: 1,
			storedAtMs: clock.now().getTime(),
			route: "topic",
		});
		w.refuse(sub, new TopologyReadRefusedError("permission"));

		await consumer.receive(delivery);

		expect(settlementOf(delivery)).toEqual({
			acked: false,
			nacked: true,
			parked: false,
		});
	});

	describe("when stopped while a handler runs", () => {
		let finish: PromiseWithResolvers<void>;
		let signal: AbortSignal;
		let pending: Promise<FakeDeliveredMessage>;
		let cutoff: AbortController;
		let stopping: Promise<void>;

		beforeEach(async () => {
			const entered = Promise.withResolvers<AbortSignal>();
			finish = Promise.withResolvers<void>();
			const sub = subscription({
				handler: {
					async handle(_event, context) {
						entered.resolve(context.signal);
						await finish.promise;
					},
				},
			});
			const w = await running(sub);
			pending = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			signal = await entered.promise;
			cutoff = new AbortController();
			stopping = w.stop(cutoff.signal);
		});

		afterEach(async () => {
			finish.resolve();
			cutoff.abort();
			await pending;
			await stopping;
		});

		it("leaves the handler's signal live until the cutoff", () => {
			expect(signal.aborted).toBe(false);
		});

		it("acknowledges a handler that finishes before the cutoff", async () => {
			finish.resolve();

			expect(settlementOf(await pending)).toEqual({
				acked: true,
				nacked: false,
				parked: false,
			});
		});

		describe("when the cutoff passes before the handler finishes", () => {
			const stopDeadline = new DeadlineExceededError({
				operation: "stop",
				deadlineMs: 1_000,
			});

			beforeEach(() => {
				cutoff.abort(stopDeadline);
			});

			it("aborts the handler's signal with the cutoff's reason", () => {
				expect(signal.reason).toBe(stopDeadline);
			});

			it("hands the delivery back at once", async () => {
				expect(await pending).toMatchObject({
					acked: false,
					nacked: true,
					retryDelayMs: undefined,
				});
			});

			it("ends the stop without waiting on the handler", async () => {
				expect(await settlesWithinATurn(stopping)).toBe(true);
			});

			it("reports the attempt failed by the cutoff", async () => {
				await pending;

				expect(probe.failedCalls.map(({ error }) => error.name)).toEqual([
					"DeadlineExceededError",
				]);
			});

			it("stops extending the delivery", async () => {
				clock.advance(DEFAULT_LEASE_MS);

				expect(await pending).toMatchObject({ extensions: 0 });
			});

			describe("when the handler finishes after the hand-back", () => {
				beforeEach(async () => {
					await pending;
					finish.resolve();
					await nextTurn();
				});

				it("settles nothing more", async () => {
					expect(settlementOf(await pending)).toEqual({
						acked: false,
						nacked: true,
						parked: false,
					});
				});

				it("reports the acknowledgement it could not make as unconfirmed", () => {
					expect(probe.ackFailedCalls.map(({ error }) => error.name)).toEqual([
						"SettlementUnconfirmedError",
					]);
				});
			});

			describe("when the handler fails after the hand-back", () => {
				beforeEach(async () => {
					await pending;
					finish.reject(new Error("the order cannot be charged"));
					await nextTurn();
				});

				it("reports the attempt failed once, by the cutoff", () => {
					expect(probe.failedCalls.map(({ error }) => error.name)).toEqual([
						"DeadlineExceededError",
					]);
				});
			});
		});
	});

	describe("when the cutoff passes while a broadcast handler runs", () => {
		let finish: PromiseWithResolvers<void>;
		let w: Worker;
		let delivery: FakeDeliveredMessage;

		beforeEach(async () => {
			const entered = Promise.withResolvers<void>();
			finish = Promise.withResolvers<void>();
			const sub = subscription({
				delivery: DeliveryMode.Broadcast,
				handler: {
					async handle() {
						entered.resolve();
						await finish.promise;
					},
				},
			});
			w = await running(sub);
			const pending = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});
			await entered.promise;
			const stopping = w.stop(AbortSignal.abort());
			delivery = await pending;
			await stopping;
		});

		afterEach(() => finish.resolve());

		it("drops the delivery as stopped, acknowledges it and counts it", () => {
			expect({
				settlement: settlementOf(delivery),
				dropped: probe.droppedCalls.map((call) => call.cause),
				counted: w.status().subscriptions.map((s) => s.dropped),
			}).toEqual({
				settlement: { acked: true, nacked: false, parked: false },
				dropped: ["stopped"],
				counted: [1],
			});
		});

		it("reports nothing unconfirmed when the handler finishes after the drop", async () => {
			finish.resolve();

			await nextTurn();

			expect(probe.ackFailedCalls).toEqual([]);
		});
	});

	describe("while a handler runs past its lease", () => {
		let release: PromiseWithResolvers<void>;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			const entered = Promise.withResolvers<void>();
			release = Promise.withResolvers<void>();
			const sub = subscription({
				leaseMs: 5_000,
				handler: {
					async handle() {
						entered.resolve();
						await release.promise;
					},
				},
			});
			const consumer = new CapturingConsumer(broker);
			await running(sub, { consumer });
			pending = broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });
			await entered.promise;
			delivered = consumer.delivered[0];
		});

		afterEach(async () => {
			release.resolve();
			await pending;
		});

		it("extends the delivery every third of its lease", async () => {
			clock.advance(1_665);
			const beforeAThird = delivered.extensions;

			await advanceInSteps(clock, { steps: 1, stepMs: 1 });
			await advanceInSteps(clock, { steps: 11, stepMs: 1_666 });

			expect([beforeAThird, delivered.extensions]).toEqual([0, 12]);
		});

		it("sends no extension while the previous one is unanswered", async () => {
			const answer = delivered.holdExtensionReplies();
			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });
			const whileUnanswered = delivered.extensions;

			answer();
			await nextTurn();
			await advanceInSteps(clock, { steps: 1, stepMs: 1_666 });

			expect([whileUnanswered, delivered.extensions]).toEqual([1, 2]);
		});

		it("keeps extending after the broker refuses an extension", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: 1_666 });

			expect(delivered.extensions).toBe(2);
		});

		it("reports each refused extension as a failed settlement", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: 1_666 });

			expect(
				probe.ackFailedCalls.map(({ msg, error }) => ({
					stage: msg.stage,
					handlerInvoked: msg.handlerInvoked,
					error,
				})),
			).toEqual([
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
			]);
		});

		it("stops extending once the handler returns", async () => {
			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });
			release.resolve();
			await pending;

			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });

			expect(delivered.extensions).toBe(12);
		});

		describe("when another instance claims the delivery", () => {
			beforeEach(async () => {
				clock.advance(1_666);
				delivered.fence();
			});

			it("stops extending it once an extension finds it fenced", async () => {
				await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

				expect(delivered).toMatchObject({
					extensions: 1,
					fencedExtensions: 1,
				});
			});

			it("still acknowledges it once the handler succeeds", async () => {
				release.resolve();
				await pending;

				expect(delivered.acked).toBe(true);
			});

			it("reports it handled once the handler succeeds", async () => {
				release.resolve();
				await pending;

				expect(probe.handledCalls).toHaveLength(1);
			});

			describe("when the handler fails", () => {
				beforeEach(async () => {
					release.reject(new Error("charge declined"));
					await pending;
				});

				it("leaves it unsettled for the new holder", () => {
					expect(delivered).toMatchObject({ acked: false, nacked: false });
				});

				it("reports the handler's failure", () => {
					expect(probe.failedCalls.map(({ error }) => error)).toEqual([
						{
							name: "Error",
							message: "charge declined",
							stack: expect.any(String),
						},
					]);
				});

				it("reports no failed settlement", () => {
					expect(probe.ackFailedCalls).toEqual([]);
				});
			});

			describe("when the handler fails permanently", () => {
				beforeEach(async () => {
					release.reject(new PermanentFailure("account closed"));
					await pending;
				});

				it("neither parks nor acknowledges it", () => {
					expect(delivered).toMatchObject({ acked: false, parked: undefined });
				});

				it("reports neither a parking nor a failed settlement", () => {
					expect(probe.parkedCalls).toEqual([]);
					expect(probe.parkFailedCalls).toEqual([]);
					expect(probe.ackFailedCalls).toEqual([]);
				});
			});
		});
	});

	describe("when a broadcast delivery outlives its lease while its handler runs", () => {
		let release: PromiseWithResolvers<void>;
		let sub: Subscription;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			const entered = Promise.withResolvers<void>();
			release = Promise.withResolvers<void>();
			release.promise.catch(() => {});
			sub = subscription({
				delivery: DeliveryMode.Broadcast,
				leaseMs: 5_000,
				handler: {
					async handle() {
						entered.resolve();
						await release.promise;
					},
				},
			});
			const consumer = new CapturingConsumer(broker);
			await running(sub, { consumer });
			pending = broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });
			await entered.promise;
			delivered = consumer.delivered[0];
			delivered.fence();
		});

		afterEach(async () => {
			release.resolve();
			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });
			await pending;
		});

		it("extends the copy the broker gave out last", async () => {
			const redelivered = await broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({}),
				count: 2,
			});

			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

			expect([delivered.fencedExtensions, redelivered.extensions]).toEqual([
				0, 3,
			]);
		});

		it("extends a copy found fenced no more when the handler runs again", async () => {
			await advanceInSteps(clock, { steps: 1, stepMs: 1_666 });
			release.reject(new Error("cache unavailable"));

			await advanceInSteps(clock, { steps: 6, stepMs: 1_666 });

			expect(delivered.fencedExtensions).toBe(1);
		});
	});

	describe("while a park waits past its lease", () => {
		let releasePark: () => void;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			const sub = subscription({
				leaseMs: 5_000,
				handler: {
					async handle() {
						throw new PermanentFailure("account closed");
					},
				},
			});
			const consumer = new CapturingConsumer(broker);
			await running(sub, { consumer });
			releasePark = broker.holdParks();
			pending = broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });
			await nextTurn();
			delivered = consumer.delivered[0];
		});

		afterEach(async () => {
			releasePark();
			await pending;
		});

		it("extends the delivery every third of its lease", async () => {
			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

			expect(delivered.extensions).toBe(3);
		});

		it("reports each refused extension as a failed settlement", async () => {
			delivered.failExtensionsWith(new Error("connection lost"));

			await advanceInSteps(clock, { steps: 2, stepMs: 1_666 });

			expect(
				probe.ackFailedCalls.map(({ msg, error }) => ({
					stage: msg.stage,
					handlerInvoked: msg.handlerInvoked,
					error,
				})),
			).toEqual([
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
				{
					stage: "extend",
					handlerInvoked: true,
					error: {
						name: "Error",
						message: "connection lost",
						stack: expect.any(String),
					},
				},
			]);
		});

		it("stops extending once the park ends", async () => {
			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });
			releasePark();
			await pending;

			await advanceInSteps(clock, { steps: 3, stepMs: 1_666 });

			expect(delivered.extensions).toBe(3);
		});
	});

	describe("when a handler runs past its deadline", () => {
		let release: PromiseWithResolvers<void>;
		let signal: AbortSignal;
		let pending: Promise<FakeDeliveredMessage>;
		let delivered: FakeDeliveredMessage;

		beforeEach(async () => {
			const entered = Promise.withResolvers<AbortSignal>();
			release = Promise.withResolvers<void>();
			const sub = subscription({
				leaseMs: 5_000,
				handlerDeadlineMs: 10_000,
				handler: {
					async handle(_event, context) {
						entered.resolve(context.signal);
						await release.promise;
					},
				},
			});
			const consumer = new CapturingConsumer(broker);
			await running(sub, { consumer });
			pending = broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });
			signal = await entered.promise;
			delivered = consumer.delivered[0];
		});

		afterEach(async () => {
			release.resolve();
			await pending;
		});

		it("aborts the handler's signal with the deadline error at the deadline", () => {
			clock.advance(9_999);
			const before = signal.aborted;

			clock.advance(1);

			expect(before).toBe(false);
			expect(signal.reason).toEqual(
				anError(DeadlineExceededError, {
					operation: "handler",
					deadlineMs: 10_000,
				}),
			);
		});

		it("stops extending the delivery at the deadline", async () => {
			await advanceInSteps(clock, { steps: 6, stepMs: 1_666 });
			clock.advance(4);
			const atDeadline = delivered.extensions;

			await advanceInSteps(clock, { steps: 12, stepMs: 1_666 });

			expect([atDeadline, delivered.extensions]).toEqual([6, 6]);
		});

		it("leaves the delivery unsettled while the handler keeps running", async () => {
			clock.advance(10_000);

			expect(await settlesWithinATurn(pending)).toBe(false);
			expect(delivered).toMatchObject({ acked: false, nacked: false });
		});

		it("hands the delivery back once the handler returns", async () => {
			clock.advance(10_000);
			release.resolve();

			await pending;

			expect(delivered).toMatchObject({ acked: false, nacked: true });
		});

		it("reports the deadline as the handler's failure once it returns", async () => {
			clock.advance(10_000);
			release.resolve();

			await pending;

			expect(probe.failedCalls).toEqual([
				expect.objectContaining({
					msg: expect.objectContaining({ stage: "handler" }),
					error: expect.objectContaining({ name: "DeadlineExceededError" }),
				}),
			]);
		});
	});

	it("leaves no timer waiting once a handler returns", async () => {
		const sub = subscription();
		await running(sub);
		const before = clock.pendingTimers;

		await broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });

		expect(clock.pendingTimers).toBe(before);
	});

	describe("when a handler rejects on its aborted signal", () => {
		let pending: Promise<FakeDeliveredMessage>;

		beforeEach(async () => {
			const sub = subscription({
				handlerDeadlineMs: 10_000,
				handler: {
					async handle(_event, context) {
						await new Promise((_, reject) =>
							context.signal.addEventListener("abort", () =>
								reject(new Error("gave up")),
							),
						);
					},
				},
			});
			await running(sub);
			pending = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
			});

			clock.advance(10_000);
		});

		it("hands the delivery back", async () => {
			expect((await pending).nacked).toBe(true);
		});

		it("reports the deadline as its failure", async () => {
			await pending;

			expect(probe.failedCalls.map((call) => call.error.name)).toEqual([
				"DeadlineExceededError",
			]);
		});
	});

	it("reports the handler's own duration when every probe call takes a second", async () => {
		const slow = new SlowProbe(clock);
		const sub = subscription({
			handler: {
				async handle() {
					clock.advance(250);
				},
			},
		});
		await running(sub, { probe: slow });

		await broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) });

		expect(slow.recorded.handledCalls[0].timing.handlerDurationMs).toBe(250);
	});

	it("reports the handler's own duration when every probe call takes a second and the handler waits", async () => {
		const slow = new SlowProbe(clock);
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const sub = subscription({
			handler: {
				async handle() {
					entered.resolve();
					await release.promise;
					clock.advance(250);
				},
			},
		});
		await running(sub, { probe: slow });

		const delivered = broker.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes({}),
		});
		await entered.promise;
		release.resolve();
		await delivered;

		expect(slow.recorded.handledCalls[0].timing.handlerDurationMs).toBe(250);
	});

	describe.each([
		["a payload that is not UTF-8", undefined, Uint8Array.of(0x22, 0xff, 0x22)],
		[
			"a decoder throwing PermanentFailure",
			{
				decode(): never {
					throw new PermanentFailure("codec failed");
				},
			},
			Uint8Array.of(0x7b, 0x7d),
		],
	])("with %s", (_, decoder, payload) => {
		let sub: Subscription;
		let body: Bytes;

		beforeEach(async () => {
			sub = subscription();
			body = new Envelope({
				id: eventId,
				dispatchedAt: new Date(0),
				payload,
			}).toBytes();
			await running(sub, decoder && { codec: decoder });
		});

		it("attributes the failure to decoding before the handler", async () => {
			await broker.deliverFresh(sub, { id: "1", body });

			expect(probe.failedCalls).toMatchObject([
				{ msg: { stage: "decode", handlerInvoked: false } },
			]);
			expect(handler.events).toHaveLength(0);
		});

		it("parks a fresh delivery at once as an invalid envelope", async () => {
			const delivery = await broker.deliverFresh(sub, { id: "1", body });

			expect(settlementOf(delivery)).toEqual(PARKED);
			expect(parkedRecord(sub).details).toEqual({
				source: { cause: "invalid-envelope", brokerId: "1" },
				destination: sub.parkingAddress(),
				deliveryCount: 1,
				parkedAt: clock.now(),
			});
			expect(parkedRecord(sub).body).toEqual(body);
		});
	});

	it("hands the handler a payload nested to the full payload bound", async () => {
		const half = MAX_PAYLOAD_BYTES / 2;
		const nested = `${"[".repeat(half)}${"]".repeat(half)}`;
		const sub = subscription();
		await running(sub);

		await broker.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes(JSON.parse(nested)),
		});

		expect(JSON.stringify(handler.events[0].payload)).toBe(nested);
	});

	describe.each([
		["a malformed frame", Uint8Array.of(3), "invalid-envelope"],
		["a frame past the live frame bound", oversizedFrame(), "invalid-envelope"],
		[
			"a frame of an unsupported version",
			Uint8Array.of(2),
			"unsupported-envelope-version",
		],
	] as const)("with %s", (_, body, cause) => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = subscription();
			await running(sub);
		});

		it("attributes the failure to the envelope stage rather than the handler", async () => {
			await broker.deliverFresh(sub, { id: "1", body });

			expect(probe.failedCalls).toMatchObject([
				{ msg: { stage: "envelope", handlerInvoked: false } },
			]);
		});

		it("parks a fresh delivery at once with its cause and broker id", async () => {
			const delivery = await broker.deliverFresh(sub, { id: "1", body });

			expect(settlementOf(delivery)).toEqual(PARKED);
			expect(parkedRecord(sub).details).toEqual({
				source: { cause, brokerId: "1" },
				destination: sub.parkingAddress(),
				deliveryCount: 1,
				parkedAt: clock.now(),
			});
			expect(parkedRecord(sub).body).toEqual(body);
		});
	});

	it("parks a delivery whose handler fails at its last attempt, with cause exhausted", async () => {
		handler.shouldFail = true;
		const sub = subscription({ maxAttempts: 5 });
		await running(sub);

		const msg = await broker.redeliver(sub, {
			id: "1",
			body: envelopeBytes({}),
			count: 5,
		});

		expect(parkedRecord(sub).details).toMatchObject({
			source: { cause: "exhausted" },
			deliveryCount: 5,
		});
		expect([handler.events.length, settlementOf(msg)]).toEqual([1, PARKED]);
	});

	describe("when a sixth delivery arrives past its five attempts", () => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = subscription();
			await running(sub);

			await broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({}),
				count: 6,
			});
		});

		it("parks it with cause delivery-limit", () => {
			expect(parkedRecord(sub).details).toMatchObject({
				source: { cause: "delivery-limit" },
				deliveryCount: 6,
			});
		});

		it("never runs the handler", () => {
			expect(handler.events).toHaveLength(0);
		});

		it("reports the parking's cause as delivery-limit", () => {
			expect(probe.parkedCalls[0].cause).toBe("delivery-limit");
		});

		it("reports it parked without the handler having run", () => {
			expect(probe.parkedCalls[0].msg).toMatchObject({
				deliveryCount: 6,
				handlerInvoked: false,
			});
		});
	});

	it("builds the event from the envelope and the broker delivery count", async () => {
		const sub = subscription();
		await running(sub);
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");
		const body = new Envelope({
			id: eventId,
			dispatchedAt,
			payload: utf8.encode(JSON.stringify({ a: 1 })),
		}).toBytes();

		await broker.deliverFresh(sub, { id: "42-0", body });

		expect(handler.events[0]).toMatchObject({
			id: eventId.value,
			producer: eventId.producer,
			deliveryCount: 1,
			dispatchedAt,
			topic: { name: "user.created" },
			payload: { a: 1 },
		});
	});

	it("reports a sweep step its subscription's consumer failed", async () => {
		const lifetime = new ConsumerLifetime();
		await running(subscription(), {
			consumer: {
				prepare: async () => ({
					lifetime,
					async activate() {},
					async stop() {},
				}),
			},
		});

		lifetime.sweepFailed(new Error("NOPERM XTRIM"));

		expect(probe.sweepFailedCalls).toEqual([
			{
				topic: { name: "user.created" },
				error: {
					name: "Error",
					message: "NOPERM XTRIM",
					stack: expect.any(String),
				},
			},
		]);
	});

	describe("when it prepares a subscription", () => {
		it.each([
			["untilAcknowledged", true],
			["window", false],
		] as const)(
			"tells the consumer whether a %s topic removes acknowledged messages",
			async (strategy, removesAcknowledged) => {
				const consumer = new TermsRecordingConsumer(broker);
				const sub = subscription();
				const w = worker({ consumer });
				w.register(sub);

				await w.start({
					waiting: [],
					ended: [],
					terms: new Map([
						[sub.key(), { leaseMs: sub.leaseMs, maxAttempts: 3 }],
					]),
					retentions: new Map([
						[
							topic.key(),
							{ strategy, maxAgeMs: 60_000, deduplicationWindowMs: 60_000 },
						],
					]),
				});

				expect(
					consumer.prepared.map((terms) => terms.removesAcknowledged),
				).toEqual([removesAcknowledged]);
			},
		);

		it("tells the consumer its topic keeps acknowledged messages when started with no plan, since no record says otherwise", async () => {
			const consumer = new TermsRecordingConsumer(broker);
			const w = worker({ consumer });
			w.register(subscription());

			await w.start();

			expect(
				consumer.prepared.map((terms) => terms.removesAcknowledged),
			).toEqual([false]);
		});
	});

	describe("when a delivery fails close to its topic's age", () => {
		const maxAgeMs = 60_000;
		const leaseMs = 5_000;
		let sub: Subscription;

		beforeEach(async () => {
			handler.shouldFail = true;
			sub = subscription({ leaseMs });
			const w = worker();
			w.register(sub);
			await w.start({
				waiting: [],
				ended: [],
				terms: new Map([
					[sub.key(), { leaseMs, maxAttempts: sub.retry.maxAttempts }],
				]),
				retentions: new Map([
					[
						topic.key(),
						{
							strategy: "untilAcknowledged",
							maxAgeMs,
							deduplicationWindowMs: maxAgeMs,
						},
					],
				]),
			});
		});

		function storedAgo(ageMs: number) {
			return broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({}),
				storedAtMs: clock.now().getTime() - ageMs,
			});
		}

		it("parks it with cause retention-deadline once its handler ran", async () => {
			const msg = await storedAgo(55_000);

			expect(parkedRecord(sub).details).toMatchObject({
				source: { cause: "retention-deadline" },
				deliveryCount: 1,
			});
			expect([handler.events.length, settlementOf(msg)]).toEqual([1, PARKED]);
		});

		it("retries it while its message outlasts the next retry and lease", async () => {
			const msg = await storedAgo(50_000);

			expect(settlementOf(msg)).toEqual({
				acked: false,
				nacked: true,
				parked: false,
			});
		});

		it("acknowledges it when its handler succeeds", async () => {
			handler.shouldFail = false;

			const msg = await storedAgo(55_000);

			expect(settlementOf(msg)).toEqual({
				acked: true,
				nacked: false,
				parked: false,
			});
		});
	});

	it("retries a failing delivery of a topic whose age it does not know", async () => {
		handler.shouldFail = true;
		const sub = subscription();
		await running(sub);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes({}),
			storedAtMs: clock.now().getTime() - 365 * 24 * 60 * 60 * 1000,
		});

		expect(settlementOf(msg)).toEqual({
			acked: false,
			nacked: true,
			parked: false,
		});
	});

	describe("when the handler throws", () => {
		let msg: FakeDeliveredMessage;

		beforeEach(async () => {
			handler.shouldFail = true;
			const sub = subscription();
			await running(sub);

			msg = await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});
		});

		it("nacks the delivery", () => {
			expect(msg.nacked).toBe(true);
			expect(msg.acked).toBe(false);
		});

		it("reports a failure instead of a processing", () => {
			expect(probe.failedCalls).toHaveLength(1);
			expect(probe.handledCalls).toHaveLength(0);
		});
	});

	it("delays the retry of a failing fresh delivery by the first step of the curve", async () => {
		handler.shouldFail = true;
		const sub = subscription();
		await running(sub);

		const msg = await broker.deliverFresh(sub, {
			id: "1",
			body: envelopeBytes({ x: 1 }),
		});

		expect(msg.retryDelayMs).toBe(750);
	});

	it("grows the retry delay of a failing redelivery with its attempt", async () => {
		handler.shouldFail = true;
		const sub = subscription();
		await running(sub);

		const msg = await broker.redeliver(sub, {
			id: "1",
			body: envelopeBytes({ x: 1 }),
			count: 3,
		});

		expect(msg.retryDelayMs).toBe(3000);
	});

	it("caps the retry delay at the lease its record governs, not the lease it declared", async () => {
		handler.shouldFail = true;
		const sub = subscription({ leaseMs: 30_000, maxAttempts: 10 });
		const w = await running(sub);
		w.governTerms(new Map([[sub.key(), { leaseMs: 5_000, maxAttempts: 10 }]]));

		const msg = await broker.redeliver(sub, {
			id: "1",
			body: envelopeBytes({ x: 1 }),
			count: 6,
		});

		expect(msg.retryDelayMs).toBe(3_750);
	});

	it.each<[string, EventHandler]>([
		[
			"rejected",
			{
				async handle() {
					throw new PermanentFailure("account closed");
				},
			},
		],
		[
			"thrown before the handler returns",
			{
				handle(): Promise<void> {
					throw new PermanentFailure("account closed");
				},
			},
		],
	])(
		"parks a permanent handler failure %s on its first invocation with the event's original bytes and identity",
		async (_, permanent) => {
			const sub = subscription({ handler: permanent });
			await running(sub);
			const body = envelopeBytes({ order: 42 });

			const delivery = await broker.deliverFresh(sub, { id: "native-9", body });

			expect(settlementOf(delivery)).toEqual(PARKED);
			const record = parkedRecord(sub);
			expect(record.eventId).toEqual(eventId);
			expect(record.body).toEqual(body);
			expect(record.details.source).toEqual({ cause: "permanent-failure" });
			expect(record.details.deliveryCount).toBe(1);
		},
	);

	describe("attempt accounting", () => {
		it("attempts the handler on a fresh delivery even when maxAttempts is 1", async () => {
			const sub = subscription({ maxAttempts: 1 });
			await running(sub);

			await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(handler.events).toHaveLength(1);
		});

		it("acks a successful fresh delivery without parking it when maxAttempts is 1", async () => {
			const sub = subscription({ maxAttempts: 1 });
			await running(sub);

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(msg.acked).toBe(true);
			expect(broker.publishedTo(sub.parkingAddress())).toHaveLength(0);
		});

		describe("when maxAttempts is 1 and the first attempt fails", () => {
			let body: Bytes;
			let sub: Subscription;
			let dead: FakeDeliveredMessage;

			beforeEach(async () => {
				handler.shouldFail = true;
				sub = subscription({ maxAttempts: 1 });
				await running(sub);
				body = envelopeBytes({ x: 1 });

				dead = await broker.deliverFresh(sub, { id: "1", body });
			});

			it("runs the handler once", () => {
				expect(handler.events).toHaveLength(1);
			});

			it("parks the event", () => {
				expect(broker.publishedTo(sub.parkingAddress())).toHaveLength(1);
				expect(parkedRecord(sub)).toMatchObject({ eventId, body });
			});

			it("settles the delivery through the park alone", () => {
				expect(settlementOf(dead)).toEqual(PARKED);
			});

			it("reports the parking as exhausted", () => {
				expect(probe.parkedCalls).toMatchObject([{ cause: "exhausted" }]);
			});
		});

		describe("when maxAttempts is 2 and both attempts fail", () => {
			let body: Bytes;
			let sub: Subscription;
			let dead: FakeDeliveredMessage;

			beforeEach(async () => {
				handler.shouldFail = true;
				sub = subscription({ maxAttempts: 2 });
				await running(sub);
				body = envelopeBytes({ x: 1 });
				await broker.deliverFresh(sub, { id: "1", body });

				dead = await broker.redeliver(sub, { id: "1", body, count: 2 });
			});

			it("runs the handler twice", () => {
				expect(handler.events).toHaveLength(2);
			});

			it("parks the second failure", () => {
				expect(broker.publishedTo(sub.parkingAddress())).toHaveLength(1);
			});

			it("settles the delivery through the park alone", () => {
				expect(settlementOf(dead)).toEqual(PARKED);
			});
		});

		describe("when the handler recovers on redelivery", () => {
			let body: Bytes;
			let sub: Subscription;
			let second: FakeDeliveredMessage;

			beforeEach(async () => {
				sub = subscription({ maxAttempts: 3 });
				await running(sub);
				body = envelopeBytes({ x: 1 });
				handler.shouldFail = true;
				await broker.deliverFresh(sub, { id: "1", body });
				handler.shouldFail = false;

				second = await broker.redeliver(sub, { id: "1", body, count: 2 });
			});

			it("re-attempts the handler", () => {
				expect(handler.events).toHaveLength(2);
			});

			it("acks the redelivery without parking it", () => {
				expect(second.acked).toBe(true);
				expect(broker.publishedTo(sub.parkingAddress())).toHaveLength(0);
			});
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

	describe("when the broker does not confirm the ack after a successful handler", () => {
		const ackError = new Error("ack rejected");
		const LONGEST_RETRY_DELAY_MS = 500;
		let sub: Subscription;
		let w: Worker;
		let pending: Promise<FakeDeliveredMessage>;
		let msg: FakeDeliveredMessage;

		async function unconfirmed({
			delivery = DeliveryMode.Competing,
			...props
		}: Parameters<typeof worker>[0] & { delivery?: DeliveryMode } = {}) {
			const consumer = new CapturingConsumer(broker);
			sub = subscription({ delivery });
			w = await running(sub, { ...props, consumer });
			broker.failAcksWith(ackError);
			pending = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});
			await nextTurn();
			msg = consumer.delivered[0];
		}

		async function leasePasses(): Promise<void> {
			await advanceInSteps(clock, {
				steps: DEFAULT_LEASE_MS / LONGEST_RETRY_DELAY_MS,
				stepMs: LONGEST_RETRY_DELAY_MS,
			});
		}

		it("sends the acknowledgement again until the broker confirms it, and runs the handler once", async () => {
			await unconfirmed();
			clock.advance(LONGEST_RETRY_DELAY_MS);
			await nextTurn();
			msg.failAckWith(undefined);

			clock.advance(LONGEST_RETRY_DELAY_MS);
			await pending;

			expect({
				settlement: settlementOf(msg),
				runs: handler.events.length,
				handled: probe.handledCalls.length,
				ackFailed: probe.ackFailedCalls,
			}).toEqual({
				settlement: { acked: true, nacked: false, parked: false },
				runs: 1,
				handled: 1,
				ackFailed: [],
			});
		});

		it.each([
			{ fraction: 0, delayMs: 250 },
			{ fraction: 0.5, delayMs: 375 },
		])(
			"waits $delayMs ms before it sends the acknowledgement again when chance picks $fraction",
			async ({ fraction, delayMs }) => {
				await unconfirmed({ random: new FakeRandom(fraction) });
				msg.failAckWith(undefined);

				clock.advance(delayMs - 1);
				await nextTurn();
				const early = msg.acked;
				clock.advance(1);
				await pending;

				expect({ early, due: msg.acked }).toEqual({ early: false, due: true });
			},
		);

		it("sets a broadcast redelivery aside while it sends the acknowledgement again", async () => {
			await unconfirmed({ delivery: DeliveryMode.Broadcast });

			await broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
				count: 2,
			});

			expect(handler.events).toHaveLength(1);
		});

		it("acknowledges the broadcast redelivery it set aside once a lease has passed", async () => {
			await unconfirmed({ delivery: DeliveryMode.Broadcast });
			broker.failAcksWith(undefined);
			const redelivery = await broker.redeliver(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
				count: 2,
			});

			await leasePasses();
			await pending;

			expect({
				runs: handler.events.length,
				redelivery: settlementOf(redelivery),
				handled: probe.handledCalls.length,
				ackFailed: probe.ackFailedCalls,
			}).toEqual({
				runs: 1,
				redelivery: { acked: true, nacked: false, parked: false },
				handled: 1,
				ackFailed: [],
			});
		});

		it("reports ackFailed once a broadcast redelivery has had its own lease, though the broker has given out another", async () => {
			await unconfirmed({ delivery: DeliveryMode.Broadcast });
			const redelivered = (count: number) =>
				broker.redeliver(sub, {
					id: "1",
					body: envelopeBytes({ x: 1 }),
					count,
				});
			await redelivered(2);
			await leasePasses();
			await redelivered(3);

			await leasePasses();
			await pending;

			expect(probe.ackFailedCalls).toHaveLength(1);
		});

		it("leaves the delivery unacknowledged for the broker to deliver again once a lease has passed", async () => {
			await unconfirmed();

			await leasePasses();

			expect(settlementOf(await pending)).toEqual({
				acked: false,
				nacked: false,
				parked: false,
			});
		});

		it("reports ackFailed once a lease has passed, instead of handled or failed", async () => {
			await unconfirmed();

			await leasePasses();
			await pending;

			expect(handler.events).toHaveLength(1);
			expect(probe.ackFailedCalls).toMatchObject([
				{ error: { name: ackError.name, message: ackError.message } },
			]);
			expect(probe.failedCalls).toHaveLength(0);
			expect(probe.handledCalls).toHaveLength(0);
		});

		it("gives up at the stop cutoff", async () => {
			await unconfirmed();

			await w.stop(AbortSignal.abort());

			expect(probe.ackFailedCalls).toHaveLength(1);
		});

		it("gives up once the subscription has ended", async () => {
			await unconfirmed();

			w.refuse(sub, new TopologyReadRefusedError("permission"));
			await pending;

			expect(probe.ackFailedCalls).toHaveLength(1);
		});

		it("leaves the delivery unacknowledged when the probe throws too", async () => {
			await unconfirmed({ probe: new ThrowingProbe() });

			await leasePasses();

			expect((await pending).acked).toBe(false);
		});
	});

	describe("when the broker does not confirm the acknowledgement of a parked delivery", () => {
		let sub: Subscription;
		let w: Worker;
		let parking: Promise<unknown>;

		beforeEach(async () => {
			sub = subscription({
				handler: {
					async handle() {
						throw new PermanentFailure("account closed");
					},
				},
			});
			w = await running(sub);
			broker.loseParkAcknowledgements();
			parking = rejectionOf(
				broker.deliverFresh(sub, { id: "1", body: envelopeBytes({}) }),
			);
			await nextTurn();
		});

		it("gives up at the stop cutoff", async () => {
			const cutoff = new AbortController();
			const stopping = w.stop(cutoff.signal);
			await nextTurn();
			const beforeCutoff = probe.parkFailedCalls.length;

			cutoff.abort();
			const stopped = await settlesWithinATurn(stopping);

			expect({
				stopped,
				failures: [beforeCutoff, probe.parkFailedCalls.length],
			}).toEqual({ stopped: true, failures: [0, 1] });
		});

		it("gives up once the subscription has ended", async () => {
			w.refuse(sub, new TopologyReadRefusedError("permission"));

			expect(await parking).toBeInstanceOf(SettlementUnconfirmedError);
		});
	});

	describe("when the park fails", () => {
		const parkError = new Error("parking refused");
		let dead: FakeDeliveredMessage;
		let sub: Subscription;

		beforeEach(async () => {
			handler.shouldFail = true;
			sub = subscription({ maxAttempts: 1 });
			await running(sub);
			broker.failParksWith(parkError);

			await broker.publish(sub.topic, envelopeBytes({ x: 1 }), eventId);
			await broker.idle();
			dead = broker.deliveries[0];
		});

		it("propagates the park's refusal to the consumer", async () => {
			const delivering = broker.deliverFresh(sub, {
				id: "2",
				body: envelopeBytes({ x: 2 }),
			});

			expect(await rejectionOf(delivering)).toBe(parkError);
		});

		it("leaves the delivery pending for a later delivery to park", () => {
			expect(settlementOf(dead)).toEqual(PENDING);
		});

		it("stores no dead letter", () => {
			expect(broker.publishedTo(sub.parkingAddress())).toHaveLength(0);
		});

		it("reports parkFailed with the park's error", () => {
			expect(probe.parkFailedCalls).toMatchObject([
				{ error: { name: parkError.name, message: parkError.message } },
			]);
		});

		it("reports no parking", () => {
			expect(probe.parkedCalls).toEqual([]);
		});
	});

	describe("when the probe throws", () => {
		it("still acks a handled message", async () => {
			const sub = subscription();
			await running(sub, { probe: new ThrowingProbe() });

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
			await running(sub, { probe: new ThrowingProbe() });

			const msg = await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(msg.nacked).toBe(true);
		});

		it("still parks an exhausted message", async () => {
			handler.shouldFail = true;
			const sub = subscription({ maxAttempts: 1 });
			await running(sub, { probe: new ThrowingProbe() });
			const body = envelopeBytes({ x: 1 });

			const dead = await broker.deliverFresh(sub, { id: "1", body });

			expect(settlementOf(dead)).toEqual(PARKED);
		});
	});

	describe("when a probe attempts to settle or overwrite a failed delivery", () => {
		let sub: Subscription;
		let body: Bytes;

		beforeEach(async () => {
			const observer = Object.assign(new FakeProbe(), {
				failed(_sub: unknown, msg: object) {
					Reflect.get(msg, "ack")?.call(msg);
					Reflect.get(msg, "body")?.fill(0);
				},
			});
			sub = subscription();
			await running(sub, { probe: observer });
			body = envelopeBytes("original payload");
			handler.shouldFail = true;
		});

		it("leaves the failed delivery nacked and unacknowledged", async () => {
			const first = await broker.deliverFresh(sub, { id: "1", body });

			expect(first.acked).toBe(false);
			expect(first.nacked).toBe(true);
		});

		it("redelivers the original bytes", async () => {
			await broker.deliverFresh(sub, { id: "1", body });
			handler.shouldFail = false;

			await broker.redeliver(sub, { id: "1", body, count: 2 });

			expect(handler.payloads()).toEqual([
				"original payload",
				"original payload",
			]);
		});
	});

	describe("reports to the probe only after the broker side-effect", () => {
		let order: OrderProbe;

		beforeEach(() => {
			order = new OrderProbe();
		});

		it("acks before reporting a handled message", async () => {
			const sub = subscription();
			await running(sub, { probe: order, consumer: order.observe(broker) });

			await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "handled", acked: true, nacked: false },
			]);
		});

		it("nacks before reporting a failure", async () => {
			handler.shouldFail = true;
			const sub = subscription();
			await running(sub, { probe: order, consumer: order.observe(broker) });

			await broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: true },
			]);
		});

		it("reports ackFailed without a nack when the ack fails", async () => {
			const sub = subscription();
			await running(sub, { probe: order, consumer: order.observe(broker) });
			broker.failAcksWith(new Error("ack rejected"));

			const pending = broker.deliverFresh(sub, {
				id: "1",
				body: envelopeBytes({ x: 1 }),
			});
			await advanceInSteps(clock, { steps: 2, stepMs: DEFAULT_LEASE_MS });
			await pending;

			expect(order.calls).toEqual([
				{ call: "ackFailed", acked: false, nacked: false },
			]);
		});

		it("settles the park before reporting it", async () => {
			handler.shouldFail = true;
			const sub = subscription({ maxAttempts: 1 });
			await running(sub, { probe: order, consumer: order.observe(broker) });
			const body = envelopeBytes({ x: 1 });

			await broker.deliverFresh(sub, { id: "1", body });

			expect(order.calls).toEqual([
				{ call: "failed", acked: false, nacked: false },
				{ call: "parked", acked: false, nacked: false, parked: true },
			]);
		});
	});

	describe("start", () => {
		it("rejects a second start", async () => {
			const w = await running(subscription());

			const again = w.start();

			expect(await rejectionOf(again)).toEqual(
				anError(WorkerAlreadyStartedError),
			);
		});

		it("rejects a restart after a resolved stop", async () => {
			const w = await running(subscription());
			await w.stop(AbortSignal.abort());

			const restart = w.start();

			expect(await rejectionOf(restart)).toEqual(
				anError(WorkerAlreadyStartedError),
			);
		});

		it("leaves no consumer reading after a refused restart", async () => {
			const sub = subscription();
			const w = await running(sub);
			await w.stop(AbortSignal.abort());

			await caught(w.start());

			expect(broker.isConsuming(sub)).toBe(false);
		});

		it("rejects a start after a stop that came before any start", async () => {
			const w = worker();
			w.register(subscription());
			await w.stop(AbortSignal.abort());

			const start = w.start();

			expect(await rejectionOf(start)).toEqual(
				anError(WorkerAlreadyStartedError),
			);
		});

		it("rejects registration after stop", async () => {
			const w = worker();
			await w.stop(AbortSignal.abort());

			expect(() => w.register(subscription())).toThrow(
				anError(WorkerAlreadyStartedError),
			);
		});

		it("rejects registration after start", async () => {
			const w = await running(subscription({ name: "one" }));

			expect(() => w.register(subscription({ name: "two" }))).toThrow(
				anError(WorkerAlreadyStartedError),
			);
		});

		describe("after a failed start", () => {
			const failure = new Error("denied");
			let prepared: PreparedConsumer[];
			let w: Worker;

			beforeEach(async () => {
				prepared = [];
				w = worker({
					consumer: {
						async prepare(binding, lease, deliver) {
							if (binding.name === "failing") throw failure;

							const consumer = await broker.prepare(binding, lease, deliver);
							prepared.push(consumer);
							return consumer;
						},
					},
				});
				w.register(subscription({ name: "sibling" }));
				w.register(subscription({ name: "failing" }));
				await caught(w.start());
			});

			it("rejects a retry", async () => {
				const retry = w.start();

				expect(await rejectionOf(retry)).toEqual(
					anError(WorkerAlreadyStartedError),
				);
			});

			it("stops the sibling's prepared consumer", () => {
				expect(prepared).toMatchObject([
					{ lifetime: { state: { status: "stopped" } } },
				]);
			});

			it("ends terminal with the binding failure", async () => {
				expect(await w.ended).toMatchObject({
					status: "terminal",
					reason: "failed",
				});
			});
		});
	});

	it("delivers a non-UTF-8 payload through the codec unchanged", async () => {
		const rawCodec = new RawBytesCodec();
		const raw = new Uint8Array([0xff, 0xfe, 0x00, 0x10, 0x7f]);
		const sub = subscription();
		await running(sub, { codec: rawCodec });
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
		const w = await running(sub);

		await w.stop(AbortSignal.abort());

		expect(broker.isConsuming(sub)).toBe(false);
	});

	it("waits at its stop for a handler its consumer no longer waits for", async () => {
		const consumer = new CallbackConsumer();
		const finish = Promise.withResolvers<void>();
		const w = await running(
			subscription({ handler: { handle: () => finish.promise } }),
			{ consumer },
		);
		const handled = consumer.receive(
			new FakeDeliveredMessage({
				topic,
				id: "7",
				body: envelopeBytes({}),
				deliveryCount: 1,
				storedAtMs: clock.now().getTime(),
				route: "topic",
			}),
		);

		const stopped = w.stop(new AbortController().signal);
		const stoppedWhileHandling = await settlesWithinATurn(stopped);
		finish.resolve();
		await handled;

		expect([stoppedWhileHandling, await settlesWithinATurn(stopped)]).toEqual([
			false,
			true,
		]);
	});

	describe("when consumers fail to stop", () => {
		const first = new Error("first stop failed");
		const third = new Error("third stop failed");
		const failing = (error: Error) => async () => {
			throw error;
		};
		const stopFailure = (subscription: string, cause: Error) =>
			anError(ConsumerStopFailedError, {
				topic: topic.name,
				subscription,
				cause,
			});
		let held: PromiseWithResolvers<void>;

		beforeEach(() => {
			held = Promise.withResolvers<void>();
		});

		afterEach(() => {
			held.resolve();
		});

		describe("with three consumers where the first and third fail", () => {
			let second: Subscription;
			let w: Worker;

			beforeEach(async () => {
				const consumer = new StopOverridingConsumer(
					broker,
					new Map([
						["first", failing(first)],
						["third", failing(third)],
					]),
				);
				second = subscription({ name: "second" });
				w = worker({ consumer });
				w.register(subscription({ name: "first" }));
				w.register(second);
				w.register(subscription({ name: "third" }));
				await w.start();
			});

			it("rejects with every cause", async () => {
				const stopping = w.stop(AbortSignal.abort());

				expect(await rejectionOf(stopping)).toEqual(
					anError(WorkerStopFailedError, {
						errors: [stopFailure("first", first), stopFailure("third", third)],
					}),
				);
			});

			it("still stops every other consumer", async () => {
				await caught(w.stop(AbortSignal.abort()));

				expect(broker.isConsuming(second)).toBe(false);
			});
		});

		it("rejects when a single consumer fails to stop", async () => {
			const consumer = new StopOverridingConsumer(
				broker,
				new Map([["first", failing(first)]]),
			);
			const w = await running(subscription({ name: "first" }), { consumer });

			const stopping = w.stop(AbortSignal.abort());

			expect(await rejectionOf(stopping)).toMatchObject({
				errors: [stopFailure("first", first)],
			});
		});

		it("stops the other consumers while one stop is still pending", async () => {
			const second = subscription({ name: "second" });
			const consumer = new StopOverridingConsumer(
				broker,
				new Map([["first", () => held.promise]]),
			);
			const w = worker({ consumer });
			w.register(subscription({ name: "first" }));
			w.register(second);
			await w.start();

			void w.stop(AbortSignal.abort());

			expect(broker.isConsuming(second)).toBe(false);
		});
	});
});
