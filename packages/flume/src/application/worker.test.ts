import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import {
	DuplicateSubscriptionError,
	InvalidDeliveryError,
	JsonCodec,
	Subscription,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { CallbackConsumer } from "../test-support/callback-consumer";
import { connectedBroker } from "../test-support/connected-broker";
import { envelopeBytes } from "../test-support/envelope-bytes";
import { JSON_EVENT_ID, jsonEnvelope } from "../test-support/json-envelope";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { RunningWorkers } from "../test-support/running-workers";
import { sendEmail } from "../test-support/send-email";
import { TermsRecordingConsumer } from "../test-support/terms-recording-consumer";
import { UNSWEPT_TOPICS } from "../test-support/unswept-topics";
import { userCreatedDelivery } from "../test-support/user-created-delivery";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeDeliveredMessage } from "../testing/fake-delivered-message";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { RecordingHandler } from "../testing/recording-handler";
import { DeclaredTopics } from "./declared-topics";
import { Dispatcher } from "./dispatcher";
import { Worker } from "./worker";

describe(Worker, () => {
	const topic = new Topic("user.created");
	let broker: FakeBroker;
	let clock: FakeClock;
	let probe: FakeProbe;
	let handler: RecordingHandler;
	let workers: RunningWorkers;

	beforeEach(async () => {
		clock = new FakeClock();
		broker = await connectedBroker(new FakeServer(), { clock });
		probe = new FakeProbe();
		handler = new RecordingHandler();
		workers = RunningWorkers.over(broker, { clock, probe });
	});

	afterEach(() => workers.stop());

	describe("register", () => {
		it("rejects a second subscription with the same topic and name", () => {
			const w = workers.create();
			w.register(sendEmail({ handler, name: "send-email" }));

			expect(() =>
				w.register(sendEmail({ handler, name: "send-email" })),
			).toThrow(
				anError(DuplicateSubscriptionError, {
					topic: "user.created",
					namespace: "billing",
					subscription: "send-email",
				}),
			);
		});

		it("accepts subscriptions that differ in name", () => {
			const w = workers.create();
			w.register(sendEmail({ handler, name: "one" }));

			const health = w.register(sendEmail({ handler, name: "two" }));

			expect(health.identity).toMatchObject({ name: "two" });
		});
	});

	describe("with dispatched events", () => {
		let sub: Subscription;

		beforeEach(async () => {
			sub = sendEmail({ handler });
			await workers.running(sub);
			const topics = new DeclaredTopics(broker.topology, clock, UNSWEPT_TOPICS);

			topics.add(topic);
			const dispatcher = new Dispatcher({
				publisher: broker,
				topics,
				codec: new JsonCodec(),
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

			await workers.running(sendEmail({ handler }), { consumer });
			delivery = userCreatedDelivery(clock, { deliveryCount: count });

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

	describe("when a fresh delivery is processed", () => {
		let msg: FakeDeliveredMessage;

		beforeEach(async () => {
			const sub = sendEmail({ handler });

			await workers.running(sub);

			msg = await broker.deliverFresh(sub, {
				id: "7",
				body: jsonEnvelope({ ok: true }),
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

	it("hands the handler a payload nested to the full payload bound", async () => {
		const half = MAX_PAYLOAD_BYTES / 2;
		const nested = `${"[".repeat(half)}${"]".repeat(half)}`;
		const sub = sendEmail({ handler });
		await workers.running(sub);

		await broker.deliverFresh(sub, {
			id: "1",
			body: jsonEnvelope(JSON.parse(nested)),
		});

		expect(JSON.stringify(handler.events[0].payload)).toBe(nested);
	});

	it("builds the event from the envelope and the broker delivery count", async () => {
		const sub = sendEmail({ handler });
		await workers.running(sub);
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");
		const body = jsonEnvelope({ a: 1 }, dispatchedAt);

		await broker.deliverFresh(sub, { id: "42-0", body });

		expect(handler.events[0]).toMatchObject({
			id: JSON_EVENT_ID.value,
			producer: JSON_EVENT_ID.producer,
			deliveryCount: 1,
			dispatchedAt,
			topic: { name: "user.created" },
			payload: { a: 1 },
		});
	});

	describe("when it prepares a subscription", () => {
		it.each([
			["untilAcknowledged", true],
			["window", false],
		] as const)(
			"tells the consumer whether a %s topic removes acknowledged messages",
			async (strategy, removesAcknowledged) => {
				const consumer = new TermsRecordingConsumer(broker);
				const sub = sendEmail({ handler });
				const w = workers.create({ consumer });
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
			const w = workers.create({ consumer });
			w.register(sendEmail({ handler }));

			await w.start();

			expect(
				consumer.prepared.map((terms) => terms.removesAcknowledged),
			).toEqual([false]);
		});
	});

	it("processes each handler independently when one fails", async () => {
		const handlerOne = new RecordingHandler();
		const handlerTwo = new RecordingHandler();
		handlerTwo.shouldFail = true;
		const subOne = sendEmail({ name: "one", handler: handlerOne });
		const subTwo = sendEmail({ name: "two", handler: handlerTwo });
		const w = workers.create();
		w.register(subOne);
		w.register(subTwo);
		await w.start();
		const body = jsonEnvelope({ foo: "bar" });

		const msgOne = await broker.deliverFresh(subOne, { id: "1", body });
		const msgTwo = await broker.deliverFresh(subTwo, { id: "1", body });

		expect(handlerOne.payloads()).toEqual([{ foo: "bar" }]);
		expect(handlerTwo.payloads()).toEqual([{ foo: "bar" }]);
		expect(msgOne.acked).toBe(true);
		expect(msgTwo.nacked).toBe(true);
		expect(msgTwo.acked).toBe(false);
	});

	it("delivers a non-UTF-8 payload through the codec unchanged", async () => {
		const rawCodec = new RawBytesCodec();
		const raw = new Uint8Array([0xff, 0xfe, 0x00, 0x10, 0x7f]);
		const sub = sendEmail({ handler });
		await workers.running(sub, { codec: rawCodec });
		const body = envelopeBytes(JSON_EVENT_ID, rawCodec.encode(raw));

		await broker.deliverFresh(sub, { id: "1", body });

		expect(handler.events[0].payload).toEqual(raw);
	});
});
