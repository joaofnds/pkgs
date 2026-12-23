import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import { DEFAULT_RETENTION_AGE_MS } from "../domain/retention";
import {
	EventId,
	InvalidEnvelopeError,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	JsonCodec,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	Topic,
} from "../index";
import { agedTopic } from "../test-support/aged-topic";
import { anError } from "../test-support/an-error";
import { confirmHeld } from "../test-support/confirm-held";
import { connectedBroker } from "../test-support/connected-broker";
import { dispatcherOptions } from "../test-support/dispatcher-options";
import { nextTurn } from "../test-support/event-loop-turn";
import { FailingPublisher } from "../test-support/failing-publisher";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { MiscountingCodec } from "../test-support/miscounting-codec";
import { PublishCountingProbe } from "../test-support/publish-counting-probe";
import { publishedEnvelope } from "../test-support/published-envelope";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { rejectionOf } from "../test-support/rejection-of";
import { UNSWEPT_TOPICS } from "../test-support/unswept-topics";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore, UNGUARDED } from "../testing/fake-topology-store";
import { ThrowingProbe } from "../testing/throwing-probe";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { Dispatcher, DispatcherOptions } from "./dispatcher";

describe(Dispatcher, () => {
	const topic = new Topic("user.created");
	const publishDeadlineMs = 5_000;
	let broker: FakeBroker;
	let codec: JsonCodec;
	let clock: FakeClock;
	let probe: FakeProbe;
	let options: DispatcherOptions;

	beforeEach(async () => {
		codec = new JsonCodec();
		clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
		broker = await connectedBroker(new FakeServer(), { clock });
		probe = new FakeProbe();
		options = dispatcherOptions(broker, { topic, clock, probe });
	});

	afterEach(() => confirmHeld(broker));

	it("publishes a framed envelope carrying the encoded payload", async () => {
		await new Dispatcher(options).dispatch(topic, { userId: "123" });

		expect(broker.published).toHaveLength(1);
		expect(codec.decode(publishedEnvelope(broker).payload)).toEqual({
			userId: "123",
		});
	});

	it("publishes to the topic's name", async () => {
		await new Dispatcher(options).dispatch(topic, { userId: "123" });

		expect(broker.publishedTo("user.created")).toHaveLength(1);
	});

	it("stamps dispatchedAt from the injected clock", async () => {
		await new Dispatcher(options).dispatch(topic, { userId: "123" });

		expect(publishedEnvelope(broker).dispatchedAt).toEqual(
			new Date("2026-06-18T12:00:00.000Z"),
		);
	});

	it("draws a generated event id from the injected random source", async () => {
		await new Dispatcher({ ...options, producer: "billing" }).dispatch(
			topic,
			"order",
		);

		expect(publishedEnvelope(broker).id).toMatchObject({
			producer: "billing",
			value: "fake-id-1",
		});
	});

	it("dispatches arbitrary bytes from a bounded custom codec", async () => {
		const bytes = Uint8Array.of(0xff, 0, 0xfe);

		await new Dispatcher({ ...options, codec: new RawBytesCodec() }).dispatch(
			topic,
			bytes,
		);

		expect(publishedEnvelope(broker).payload).toEqual(bytes);
	});

	it("reports the publish to the probe", async () => {
		await new Dispatcher(options).dispatch(topic, { userId: "123" });

		expect(probe.publishedTopics).toEqual([{ name: "user.created" }]);
	});

	it("publishes before reporting the publish to the probe", async () => {
		const counting = new PublishCountingProbe(broker);

		await new Dispatcher({ ...options, probe: counting }).dispatch(topic, {
			userId: "123",
		});

		expect(counting.heldByTheBroker).toEqual([1]);
	});

	it("resolves after a successful publish even when the probe throws", async () => {
		const dispatched = new Dispatcher({
			...options,
			probe: new ThrowingProbe(),
		}).dispatch(topic, { userId: "123" });

		expect(await dispatched).toBeUndefined();
		expect(broker.published).toHaveLength(1);
	});

	describe("dispatchEncoded", () => {
		it("publishes pre-encoded bytes with a decode-only codec", async () => {
			const service = new Dispatcher({
				...options,
				codec: { decode: (bytes) => bytes },
			});
			const bytes = Uint8Array.of(0xff, 0, 0xfe);

			await service.dispatchEncoded(topic, bytes);

			expect(publishedEnvelope(broker).payload).toEqual(bytes);
		});

		it("publishes the payload as it was when the emit began, though the caller changes it while the publish waits", async () => {
			broker.holdPublishes();
			const original = new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff);
			const dispatched = new Dispatcher(options).dispatchEncoded(
				topic,
				original,
			);
			await broker.publishesHeld(1);

			original.fill(0);
			broker.heldPublishes[0].confirm();
			await dispatched;

			expect(publishedEnvelope(broker).payload).toEqual(
				new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff),
			);
		});

		it("rejects a payload over the payload limit as too large without publishing", async () => {
			const oversized = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			const dispatched = new Dispatcher(options).dispatchEncoded(
				topic,
				oversized,
			);

			expect(await rejectionOf(dispatched)).toEqual(
				anError(PublishRejectedError, { reason: "frame-too-large" }),
			);
			expect(broker.published).toHaveLength(0);
		});

		it("reports a payload over the payload limit as a failed publish", async () => {
			const oversized = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			await rejectionOf(
				new Dispatcher(options).dispatchEncoded(topic, oversized),
			);

			expect(probe.publishFailedCalls).toEqual([
				{
					topic: { name: topic.name },
					failure: expect.objectContaining({
						name: "PublishRejectedError",
						reason: "frame-too-large",
					}),
				},
			]);
		});
	});

	describe("when the encoded payload exceeds the payload limit", () => {
		it("rejects the emit as too large without publishing", async () => {
			const dispatched = new Dispatcher(options).dispatch(
				topic,
				"x".repeat(MAX_PAYLOAD_BYTES),
			);

			expect(await rejectionOf(dispatched)).toEqual(
				anError(PublishRejectedError, { reason: "frame-too-large" }),
			);
			expect(broker.published).toHaveLength(0);
		});
	});

	describe.each([
		["more bytes than the destination holds", MAX_PAYLOAD_BYTES + 1],
		["a negative count", -1],
		["a fractional count", 1.5],
	])("when the codec reports %s", (_, written) => {
		it("rejects the emit as an invalid payload length without publishing", async () => {
			const lying = new MiscountingCodec(written);

			const dispatched = new Dispatcher({ ...options, codec: lying }).dispatch(
				topic,
				1,
			);

			expect(await rejectionOf(dispatched)).toEqual(
				anError(InvalidEnvelopeError, { field: "payload length" }),
			);
			expect(broker.published).toHaveLength(0);
		});
	});

	it("publishes a frame that holds only its own bytes", async () => {
		await new Dispatcher(options).dispatch(topic, 1);

		const { body } = broker.published[0];

		expect(body.buffer.byteLength).toBe(body.byteLength);
	});

	describe("with a caller id", () => {
		it("keeps the event key when the caller retries the id", async () => {
			const billing = new Dispatcher({ ...options, producer: "billing" });
			await billing.dispatch(topic, "order", { id: "request:42" });

			await billing.dispatch(topic, "order", { id: "request:42" });

			expect(publishedEnvelope(broker, 1).id.key()).toBe(
				publishedEnvelope(broker, 0).id.key(),
			);
		});

		it("scopes the id to its producer", async () => {
			await new Dispatcher({ ...options, producer: "billing" }).dispatch(
				topic,
				"order",
				{
					id: "request:42",
				},
			);

			await new Dispatcher({ ...options, producer: "shipping" }).dispatch(
				topic,
				"order",
				{
					id: "request:42",
				},
			);

			expect(publishedEnvelope(broker, 1).id.key()).not.toBe(
				publishedEnvelope(broker, 0).id.key(),
			);
		});
	});

	describe.each([
		[
			"the broker refuses before sending",
			() => broker.refusePublishes("disconnected"),
			PublishRefusedError,
			"disconnected",
		],
		[
			"the broker rejects the publish",
			() => broker.rejectPublishes("not-declared"),
			PublishRejectedError,
			"not-declared",
		],
	] as const)("when %s", (_, fail, outcome, reason) => {
		beforeEach(fail);

		it("rejects naming the reason and the event id", async () => {
			const emitted = new Dispatcher(options).dispatch(topic, "order", {
				id: "order-42",
			});

			expect(await rejectionOf(emitted)).toEqual(
				anError<PublishRefusedError | PublishRejectedError>(outcome, {
					reason,
					eventId: new EventId({ producer: "test", value: "order-42" }),
				}),
			);
			expect(broker.published).toHaveLength(0);
		});

		it("reports the failure with its class and reason instead of a publish", async () => {
			await rejectionOf(new Dispatcher(options).dispatch(topic, "order"));

			expect(probe.publishFailedCalls).toEqual([
				{
					topic: { name: topic.name },
					failure: expect.objectContaining({ name: outcome.name, reason }),
				},
			]);
			expect(probe.publishedTopics).toHaveLength(0);
		});
	});

	describe("when the publisher throws an error of no outcome class", () => {
		const boom = new TypeError("socket closed");

		it("rejects as unknown with reason unclassified, the thrown error as its cause and the event id", async () => {
			const emitted = new Dispatcher({
				...options,
				publisher: new FailingPublisher(boom),
			}).dispatch(topic, "order", { id: "order-42" });

			expect(await rejectionOf(emitted)).toEqual(
				anError(PublishUnknownError, {
					reason: "unclassified",
					cause: boom,
					eventId: new EventId({ producer: "test", value: "order-42" }),
				}),
			);
		});

		it("reports it as unknown with reason unclassified and the thrown error", async () => {
			await rejectionOf(
				new Dispatcher({
					...options,
					publisher: new FailingPublisher(boom),
				}).dispatch(topic, "order"),
			);

			expect(probe.publishFailedCalls).toEqual([
				{
					topic: { name: topic.name },
					failure: {
						name: "PublishUnknownError",
						reason: "unclassified",
						message:
							"publish outcome unknown: unclassified (TypeError: socket closed)",
						cause: {
							name: "TypeError",
							message: "socket closed",
							stack: expect.any(String),
						},
					},
				},
			]);
		});

		it("rejects with the outcome even when the probe throws", async () => {
			const emitted = new Dispatcher({
				...options,
				publisher: new FailingPublisher(boom),
				probe: new ThrowingProbe(),
			}).dispatch(topic, "order");

			expect(await rejectionOf(emitted)).toEqual(
				anError(PublishUnknownError, { reason: "unclassified", cause: boom }),
			);
		});
	});

	describe("when the codec only decodes", () => {
		it("refuses to encode a payload", async () => {
			const service = new Dispatcher({
				...options,
				codec: { decode: (bytes) => bytes },
			});

			const dispatched = service.dispatch(topic, Uint8Array.of(0xff));

			expect(await rejectionOf(dispatched)).toEqual(
				anError(InvalidFlumeConfigurationError, { field: "codec.encodeInto" }),
			);
		});
	});

	describe("when the producer is not a namespace name", () => {
		it.each(["Billing", "bill:ing", ""])(
			"refuses %p as its producer",
			(producer) => {
				expect(() => new Dispatcher({ ...options, producer })).toThrow(
					anError(InvalidNameError, { kind: "namespace", value: producer }),
				);
			},
		);
	});

	it("times a publish out after doc-55's default deadline of 5 s", async () => {
		broker.holdPublishes();
		const emitted = rejectionOf(new Dispatcher(options).dispatch(topic, {}));
		await broker.publishesHeld(1);

		clock.advance(5_000);

		expect(await emitted).toEqual(
			anError(PublishUnknownError, { reason: "deadline" }),
		);
	});

	it.each([100, 10_000])(
		"times a publish out after %p ms, at the edge of doc-55's 100 to 10000 ms",
		async (publishDeadlineMs) => {
			broker.holdPublishes();
			const emitted = rejectionOf(
				new Dispatcher({ ...options, publishDeadlineMs }).dispatch(topic, {}),
			);
			await broker.publishesHeld(1);

			clock.advance(publishDeadlineMs);

			expect(await emitted).toEqual(
				anError(PublishUnknownError, { reason: "deadline" }),
			);
		},
	);

	it("resolves a publish the broker confirms in the last millisecond of its deadline", async () => {
		broker.holdPublishes();
		const emitted = new Dispatcher(options).dispatch(topic, {}).then(
			() => "confirmed",
			(error: unknown) => error,
		);
		await broker.publishesHeld(1);
		clock.advance(5_000 - 1);

		broker.heldPublishes[0].confirm();
		const outcome = await emitted;

		expect({ outcome, unknown: probe.publishFailedCalls }).toEqual({
			outcome: "confirmed",
			unknown: [],
		});
	});

	describe("when the publish deadline is outside 100 to 10000 ms", () => {
		it.each([99, 10_001, 1_000.5, Number.NaN])(
			"refuses %p as its publish deadline",
			(publishDeadlineMs) => {
				expect(() => new Dispatcher({ ...options, publishDeadlineMs })).toThrow(
					anError(InvalidFlumeConfigurationError, {
						field: "publishDeadlineMs",
					}),
				);
			},
		);
	});

	describe("when the topic's entry read outlasts the publish deadline", () => {
		it("refuses the event as record-unavailable and never publishes it", async () => {
			const store = new GatedTopologyStore(new FakeServer(), clock, UNGUARDED);
			await new Declarer(store).declare({
				topics: [agedTopic(topic, DEFAULT_RETENTION_AGE_MS)],
				subscriptions: [],
			});
			store.hold();
			const emitted = new Dispatcher({
				...options,
				topics: new DeclaredTopics(store, clock, UNSWEPT_TOPICS),
			}).dispatch(topic, "payload");

			clock.advance(publishDeadlineMs);
			const refusal = await rejectionOf(emitted);
			store.release();
			await nextTurn();

			expect(refusal).toEqual(
				anError(PublishRefusedError, { reason: "record-unavailable" }),
			);
			expect(broker.published).toHaveLength(0);
		});
	});

	describe("when the topic's length read outlasts the publish deadline", () => {
		it("refuses the event as record-unavailable and never publishes it", async () => {
			const lengthRead = Promise.withResolvers<void>();
			const store = new FakeTopologyStore(
				new FakeServer({ capsTopicEntries: false }),
				clock,
				{ ...UNGUARDED, lengthRead: () => lengthRead.promise },
			);
			const topics = new DeclaredTopics(store, clock, UNSWEPT_TOPICS);
			topics.add(topic);
			topics.govern(
				new Map([
					[
						topic.key(),
						{
							strategy: "window",
							maxAgeMs: 3_600_000,
							deduplicationWindowMs: 120_000,
							maxEntries: 10,
						},
					],
				]),
			);
			const emitted = new Dispatcher({ ...options, topics }).dispatch(
				topic,
				"payload",
			);

			clock.advance(publishDeadlineMs);
			const refusal = await rejectionOf(emitted);
			lengthRead.resolve();
			await nextTurn();

			expect(refusal).toEqual(
				anError(PublishRefusedError, { reason: "record-unavailable" }),
			);
			expect(broker.published).toHaveLength(0);
		});
	});

	describe("when the topic's entry read after a lost publish outlasts the publish deadline", () => {
		it("rejects the event as lost", async () => {
			const store = new GatedTopologyStore(new FakeServer(), clock, UNGUARDED);
			const topics = new DeclaredTopics(store, clock, UNSWEPT_TOPICS);
			topics.add(topic);
			broker.rejectPublishes("lost");
			store.hold();
			const rejected = rejectionOf(
				new Dispatcher({ ...options, topics }).dispatch(topic, "payload"),
			);
			await nextTurn();

			clock.advance(publishDeadlineMs);
			const rejection = await rejected;
			store.release();
			await nextTurn();

			expect(rejection).toEqual(
				anError(PublishRejectedError, { reason: "lost" }),
			);
		});
	});
});
