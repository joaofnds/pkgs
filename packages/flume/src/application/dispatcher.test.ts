import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Envelope } from "../domain/envelope";
import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import { TopicDeclaration } from "../domain/topic-declaration";
import {
	type Bytes,
	type Codec,
	EventId,
	InvalidEnvelopeError,
	InvalidFlumeConfigurationError,
	InvalidNameError,
	JsonCodec,
	type Probe,
	type Publisher,
	PublishRefusedError,
	PublishRejectedError,
	PublishUnknownError,
	Retention,
	Topic,
} from "../index";
import { anError } from "../test-support/an-error";
import { nextTurn } from "../test-support/event-loop-turn";
import { GatedTopologyStore } from "../test-support/gated-topology-store";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { rejectionOf } from "../test-support/rejection-of";
import { UNSWEPT_TOPICS } from "../test-support/unswept-topics";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";
import { FakeServer } from "../testing/fake-server";
import { FakeTopologyStore, UNGUARDED } from "../testing/fake-topology-store";
import { ThrowingProbe } from "../testing/throwing-probe";
import { DeclaredTopics } from "./declared-topics";
import { Declarer } from "./declarer";
import { Dispatcher } from "./dispatcher";
import {
	PUBLISH_WINDOW_MAX_BYTES,
	PUBLISH_WINDOW_MAX_COUNT,
} from "./publish-window";

class FailingPublisher implements Publisher {
	constructor(private readonly error: Error) {}

	publish(_topic: Topic, _body: Bytes, _eventId: EventId): Promise<void> {
		return Promise.reject(this.error);
	}
}

describe(Dispatcher, () => {
	const topic = new Topic("user.created");
	const publishDeadlineMs = 5_000;
	let broker: FakeBroker;
	let codec: JsonCodec;
	let clock: FakeClock;
	let random: FakeRandom;
	let probe: FakeProbe;

	beforeEach(async () => {
		codec = new JsonCodec();
		clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
		random = new FakeRandom();
		broker = new FakeServer().connect({
			id: "0000000000000001",
			clock,
			random,
		});
		await broker.connect(new AbortController().signal);
		probe = new FakeProbe();
	});

	afterEach(() => {
		for (const held of broker.heldPublishes) held.confirm();
	});

	function dispatcher(
		props: {
			publisher?: Publisher;
			codec?: Codec;
			probe?: Probe;
			producer?: string;
			publishDeadlineMs?: number;
		} = {},
	): Dispatcher {
		const topics = new DeclaredTopics(broker.topology, clock, UNSWEPT_TOPICS);
		topics.add(topic);
		return new Dispatcher({
			publisher: props.publisher ?? broker,
			topics,
			codec: props.codec ?? codec,
			clock,
			random,
			probe: props.probe ?? probe,
			producer: props.producer ?? "test",
			publishDeadlineMs: props.publishDeadlineMs,
		});
	}

	function publishedEnvelope(index = 0): Envelope {
		return Envelope.parse(broker.published[index].body);
	}

	it("publishes a framed envelope carrying the encoded payload", async () => {
		await dispatcher().dispatch(topic, { userId: "123" });

		expect(broker.published).toHaveLength(1);
		expect(codec.decode(publishedEnvelope().payload)).toEqual({
			userId: "123",
		});
	});

	it("publishes to the topic's name", async () => {
		await dispatcher().dispatch(topic, { userId: "123" });

		expect(broker.publishedTo("user.created")).toHaveLength(1);
	});

	it("stamps dispatchedAt from the injected clock", async () => {
		await dispatcher().dispatch(topic, { userId: "123" });

		expect(publishedEnvelope().dispatchedAt).toEqual(
			new Date("2026-06-18T12:00:00.000Z"),
		);
	});

	it("draws a generated event id from the injected random source", async () => {
		await dispatcher({ producer: "billing" }).dispatch(topic, "order");

		expect(publishedEnvelope().id).toMatchObject({
			producer: "billing",
			value: "fake-id-1",
		});
	});

	it("dispatches arbitrary bytes from a bounded custom codec", async () => {
		const bytes = Uint8Array.of(0xff, 0, 0xfe);

		await dispatcher({ codec: new RawBytesCodec() }).dispatch(topic, bytes);

		expect(publishedEnvelope().payload).toEqual(bytes);
	});

	it("reports the publish to the probe", async () => {
		await dispatcher().dispatch(topic, { userId: "123" });

		expect(probe.publishedTopics).toEqual([{ name: "user.created" }]);
	});

	it("publishes before reporting the publish to the probe", async () => {
		let publishedWhenProbed = -1;
		const recordingProbe: Probe = {
			published: () => {
				publishedWhenProbed = broker.published.length;
			},
			publishFailed: () => {},
			handled: () => {},
			failed: () => {},
			ackFailed: () => {},
			parked: () => {},
			parkFailed: () => {},
		};

		await dispatcher({ probe: recordingProbe }).dispatch(topic, {
			userId: "123",
		});

		expect(publishedWhenProbed).toBe(1);
	});

	it("resolves after a successful publish even when the probe throws", async () => {
		const dispatched = dispatcher({ probe: new ThrowingProbe() }).dispatch(
			topic,
			{ userId: "123" },
		);

		expect(await dispatched).toBeUndefined();
		expect(broker.published).toHaveLength(1);
	});

	describe("dispatchEncoded", () => {
		it("publishes pre-encoded bytes with a decode-only codec", async () => {
			const service = dispatcher({ codec: { decode: (bytes) => bytes } });
			const bytes = Uint8Array.of(0xff, 0, 0xfe);

			await service.dispatchEncoded(topic, bytes);

			expect(publishedEnvelope().payload).toEqual(bytes);
		});

		it("publishes the payload as it was when the emit began, though the caller changes it while the publish waits", async () => {
			broker.holdPublishes();
			const original = new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff);
			const dispatched = dispatcher().dispatchEncoded(topic, original);
			await broker.publishesHeld(1);

			original.fill(0);
			broker.heldPublishes[0].confirm();
			await dispatched;

			expect(publishedEnvelope().payload).toEqual(
				new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff),
			);
		});

		it("rejects a payload over the payload limit as too large without publishing", async () => {
			const oversized = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			const dispatched = dispatcher().dispatchEncoded(topic, oversized);

			expect(await rejectionOf(dispatched)).toEqual(
				anError(PublishRejectedError, { reason: "frame-too-large" }),
			);
			expect(broker.published).toHaveLength(0);
		});

		it("reports a payload over the payload limit as a failed publish", async () => {
			const oversized = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			await rejectionOf(dispatcher().dispatchEncoded(topic, oversized));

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
			const dispatched = dispatcher().dispatch(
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
			const lying = new (class extends JsonCodec {
				override encodeInto(): number {
					return written;
				}
			})();

			const dispatched = dispatcher({ codec: lying }).dispatch(topic, 1);

			expect(await rejectionOf(dispatched)).toEqual(
				anError(InvalidEnvelopeError, { field: "payload length" }),
			);
			expect(broker.published).toHaveLength(0);
		});
	});

	it("publishes a frame that holds only its own bytes", async () => {
		await dispatcher().dispatch(topic, 1);

		const { body } = broker.published[0];
		expect(body.buffer.byteLength).toBe(body.byteLength);
	});

	describe("with a caller id", () => {
		it("keeps the event key when the caller retries the id", async () => {
			const billing = dispatcher({ producer: "billing" });
			await billing.dispatch(topic, "order", { id: "request:42" });

			await billing.dispatch(topic, "order", { id: "request:42" });

			expect(publishedEnvelope(1).id.key()).toBe(publishedEnvelope(0).id.key());
		});

		it("scopes the id to its producer", async () => {
			await dispatcher({ producer: "billing" }).dispatch(topic, "order", {
				id: "request:42",
			});

			await dispatcher({ producer: "shipping" }).dispatch(topic, "order", {
				id: "request:42",
			});

			expect(publishedEnvelope(1).id.key()).not.toBe(
				publishedEnvelope(0).id.key(),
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
			const emitted = dispatcher().dispatch(topic, "order", { id: "order-42" });

			expect(await rejectionOf(emitted)).toEqual(
				anError<PublishRefusedError | PublishRejectedError>(outcome, {
					reason,
					eventId: new EventId({ producer: "test", value: "order-42" }),
				}),
			);
			expect(broker.published).toHaveLength(0);
		});

		it("reports the failure with its class and reason instead of a publish", async () => {
			await rejectionOf(dispatcher().dispatch(topic, "order"));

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
			const emitted = dispatcher({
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
				dispatcher({ publisher: new FailingPublisher(boom) }).dispatch(
					topic,
					"order",
				),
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
			const emitted = dispatcher({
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
			const service = dispatcher({ codec: { decode: (bytes) => bytes } });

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
				const construct = () => dispatcher({ producer });

				expect(construct).toThrow(
					anError(InvalidNameError, { kind: "namespace", value: producer }),
				);
			},
		);
	});

	it("times a publish out after doc-55's default deadline of 5 s", async () => {
		broker.holdPublishes();
		const emitted = rejectionOf(dispatcher().dispatch(topic, {}));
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
				dispatcher({ publishDeadlineMs }).dispatch(topic, {}),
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
		const emitted = dispatcher()
			.dispatch(topic, {})
			.then(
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
				const construct = () => dispatcher({ publishDeadlineMs });

				expect(construct).toThrow(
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
				topics: [
					new TopicDeclaration({
						topic,
						owner: "orders",
						retention: Retention.DEFAULT,
					}),
				],
				subscriptions: [],
			});
			store.hold();
			const emitted = new Dispatcher({
				publisher: broker,
				topics: new DeclaredTopics(store, clock, UNSWEPT_TOPICS),
				codec,
				clock,
				random,
				probe,
				producer: "test",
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
			const emitted = new Dispatcher({
				publisher: broker,
				topics,
				codec,
				clock,
				random,
				probe,
				producer: "test",
			}).dispatch(topic, "payload");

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
				new Dispatcher({
					publisher: broker,
					topics,
					codec,
					clock,
					random,
					probe,
					producer: "test",
				}).dispatch(topic, "payload"),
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

	describe("publish window", () => {
		const frameOverhead = new Envelope({
			id: new EventId({ producer: "test", value: "e-00" }),
			dispatchedAt: new Date(0),
			payload: new Uint8Array(0),
		}).toBytes().byteLength;
		let windowed: Dispatcher;

		beforeEach(() => {
			broker.holdPublishes();
			windowed = dispatcher();
		});

		const evenFrameBytes = PUBLISH_WINDOW_MAX_BYTES / PUBLISH_WINDOW_MAX_COUNT;

		function rejectionAllowed(emit: Promise<void>): Promise<void> {
			emit.catch(() => {});
			return emit;
		}

		function emitFrame({
			index,
			frameBytes,
		}: {
			readonly index: number;
			readonly frameBytes: number;
		}): Promise<void> {
			return rejectionAllowed(
				windowed.dispatchEncoded(
					topic,
					new Uint8Array(frameBytes - frameOverhead),
					{ id: `e-${String(index).padStart(2, "0")}` },
				),
			);
		}

		function emitEvenFramesLeavingOne(): Promise<void>[] {
			return Array.from({ length: PUBLISH_WINDOW_MAX_COUNT - 1 }, (_, index) =>
				emitFrame({ index, frameBytes: evenFrameBytes }),
			);
		}

		function emitPayloads({
			count,
			payloadBytes,
		}: {
			readonly count: number;
			readonly payloadBytes: number;
		}) {
			return Array.from({ length: count }, (_, index) =>
				rejectionAllowed(
					windowed.dispatchEncoded(topic, new Uint8Array(payloadBytes), {
						id: `e-${index}`,
					}),
				),
			);
		}

		function confirmHeld(): void {
			for (const held of broker.heldPublishes) held.confirm();
		}

		function heldIds(): string[] {
			return broker.heldPublishes.map(
				(held) => Envelope.parse(held.body).id.value,
			);
		}

		it("admits doc-55's 64 publishes or 2 MiB in flight per connection", () => {
			const window = {
				count: PUBLISH_WINDOW_MAX_COUNT,
				bytes: PUBLISH_WINDOW_MAX_BYTES,
			};

			expect(window).toEqual({ count: 64, bytes: 2 * 1024 * 1024 });
		});

		it("sends the 65th publish once a held publish settles", async () => {
			emitPayloads({ count: PUBLISH_WINDOW_MAX_COUNT + 1, payloadBytes: 1024 });
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends 65 1 KiB publishes and two 10-byte ones as held publishes settle, refusing none", async () => {
			const emits = [
				...emitPayloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				}),
				windowed.dispatchEncoded(topic, new Uint8Array(10), { id: "small-1" }),
				windowed.dispatchEncoded(topic, new Uint8Array(10), { id: "small-2" }),
			];
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			confirmHeld();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 3);
			confirmHeld();

			expect(await Promise.all(emits)).toHaveLength(
				PUBLISH_WINDOW_MAX_COUNT + 3,
			);
		});

		it("sends the 65th publish once a held publish fails", async () => {
			const emits = emitPayloads({
				count: PUBLISH_WINDOW_MAX_COUNT + 1,
				payloadBytes: 1024,
			});
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			broker.heldPublishes[0].fail(new Error("broker down"));
			await rejectionOf(emits[0]);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends a waiting publish that gets room 1 ms before the publish deadline", async () => {
			emitPayloads({ count: PUBLISH_WINDOW_MAX_COUNT + 1, payloadBytes: 1024 });
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			clock.advance(publishDeadlineMs - 1);
			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends a frame that exactly fills the remaining bytes", async () => {
			emitEvenFramesLeavingOne();

			emitFrame({
				index: PUBLISH_WINDOW_MAX_COUNT - 1,
				frameBytes: evenFrameBytes,
			});
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT - 1}`);
		});

		it("sends a smaller later publish only after an earlier waiting one", async () => {
			emitEvenFramesLeavingOne();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT - 1);
			emitFrame({
				index: PUBLISH_WINDOW_MAX_COUNT - 1,
				frameBytes: evenFrameBytes + 1,
			});
			emitFrame({ index: PUBLISH_WINDOW_MAX_COUNT, frameBytes: frameOverhead });

			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().slice(-2)).toEqual([
				`e-${PUBLISH_WINDOW_MAX_COUNT - 1}`,
				`e-${PUBLISH_WINDOW_MAX_COUNT}`,
			]);
		});

		describe("when a sent publish is unconfirmed at the publish deadline", () => {
			it("rejects as unknown with reason deadline and the event id", async () => {
				const emitted = emitFrame({ index: 0, frameBytes: evenFrameBytes });
				await broker.publishesHeld(1);

				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(emitted)).toEqual(
					anError(PublishUnknownError, {
						reason: "deadline",
						eventId: new EventId({ producer: "test", value: "e-00" }),
					}),
				);
			});

			it("reports it as unknown with reason deadline", async () => {
				const emitted = emitFrame({ index: 0, frameBytes: evenFrameBytes });
				await broker.publishesHeld(1);

				clock.advance(publishDeadlineMs);
				await rejectionOf(emitted);

				expect(probe.publishFailedCalls.map(({ failure }) => failure)).toEqual([
					{
						name: "PublishUnknownError",
						reason: "deadline",
						message: "publish outcome unknown: deadline",
					},
				]);
			});

			it("keeps the publish's window slot charged until the broker settles it", async () => {
				const sent = emitPayloads({
					count: PUBLISH_WINDOW_MAX_COUNT,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);
				clock.advance(publishDeadlineMs);
				await Promise.allSettled(sent);

				const late = emitFrame({
					index: PUBLISH_WINDOW_MAX_COUNT,
					frameBytes: evenFrameBytes,
				});
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(late)).toMatchObject({
					reason: "window-full",
				});
			});
		});

		describe("when a fractional millisecond passes after the emit starts", () => {
			it("refuses at the deadline a publish that waited after a slow encode", async () => {
				windowed = dispatcher({
					codec: new (class extends JsonCodec {
						override encodeInto(value: unknown, destination: Bytes): number {
							clock.advance(0.5);
							return super.encodeInto(value, destination);
						}
					})(),
				});
				emitPayloads({ count: PUBLISH_WINDOW_MAX_COUNT, payloadBytes: 1024 });
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				const late = rejectionAllowed(windowed.dispatch(topic, "late"));
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(late)).toMatchObject({
					reason: "window-full",
				});
			});

			it("rejects at the deadline a publish admitted late and left unconfirmed", async () => {
				const emits = emitPayloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(0.5);
				broker.heldPublishes[0].confirm();
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);
				clock.advance(publishDeadlineMs);

				expect(
					await rejectionOf(emits[PUBLISH_WINDOW_MAX_COUNT]),
				).toMatchObject({ reason: "deadline" });
			});
		});

		describe("when no publish settles before the publish deadline", () => {
			it("refuses the 65th publish as window-full without sending it", async () => {
				const emits = emitPayloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(emits[PUBLISH_WINDOW_MAX_COUNT])).toEqual(
					anError(PublishRefusedError, {
						reason: "window-full",
						eventId: new EventId({
							producer: "test",
							value: `e-${PUBLISH_WINDOW_MAX_COUNT}`,
						}),
					}),
				);
				expect(heldIds()).not.toContain(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
			});

			it("reports the window-full refusal with its class and cause", async () => {
				const emits = emitPayloads({
					count: PUBLISH_WINDOW_MAX_COUNT + 1,
					payloadBytes: 1024,
				});
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(publishDeadlineMs);
				await rejectionOf(emits[PUBLISH_WINDOW_MAX_COUNT]);

				expect(
					probe.publishFailedCalls.map(({ failure }) => failure),
				).toContainEqual(
					expect.objectContaining({
						name: "PublishRefusedError",
						reason: "window-full",
					}),
				);
			});

			it("refuses a frame one byte larger than the remaining bytes", async () => {
				emitEvenFramesLeavingOne();
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT - 1);

				const over = emitFrame({
					index: PUBLISH_WINDOW_MAX_COUNT - 1,
					frameBytes: evenFrameBytes + 1,
				});
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(over)).toMatchObject({
					reason: "window-full",
				});
			});

			it.each([100, 10_000])(
				"refuses at a configured deadline of %d ms",
				async (deadlineMs) => {
					windowed = dispatcher({ publishDeadlineMs: deadlineMs });
					const emits = emitPayloads({
						count: PUBLISH_WINDOW_MAX_COUNT + 1,
						payloadBytes: 1024,
					});
					await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

					clock.advance(deadlineMs);

					expect(
						await rejectionOf(emits[PUBLISH_WINDOW_MAX_COUNT]),
					).toMatchObject({
						reason: "window-full",
					});
				},
			);
		});
	});
});
