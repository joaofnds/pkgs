import { beforeEach, describe, expect, it } from "bun:test";
import {
	type Bytes,
	type Codec,
	Dispatcher,
	Envelope,
	EventId,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	MAX_PAYLOAD_BYTES,
	type Probe,
	PUBLISH_WINDOW_MAX_BYTES,
	PUBLISH_WINDOW_MAX_COUNT,
	type Publisher,
	PublishOutcomeError,
	Topic,
} from "../index";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { rejectionOf } from "../test-support/rejection-of";
import { ThrowingProbe } from "../test-support/throwing-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";
import { FakeRandom } from "../testing/fake-random";

class FailingPublisher implements Publisher {
	constructor(private readonly error: Error) {}

	publish(_topic: Topic, _body: Bytes): Promise<void> {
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

	beforeEach(() => {
		broker = new FakeBroker();
		codec = new JsonCodec();
		clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
		random = new FakeRandom();
		probe = new FakeProbe();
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
		return new Dispatcher(
			props.publisher ?? broker,
			props.codec ?? codec,
			clock,
			random,
			props.probe ?? probe,
			{
				producer: props.producer ?? "test",
				publishDeadlineMs: props.publishDeadlineMs,
			},
		);
	}

	function publishedEnvelope(index = 0): Envelope {
		return Envelope.parse(broker.published[index].body);
	}

	it("publishes a framed envelope carrying the encoded payload", async () => {
		await dispatcher().dispatch(topic, new JsonRecord([["userId", "123"]]));

		expect(broker.published).toHaveLength(1);
		expect(broker.published[0].topic.name).toBe("user.created");
		expect(codec.decode(publishedEnvelope().payload)).toEqual({
			userId: "123",
		});
	});

	it("stamps dispatchedAt from the injected clock", async () => {
		await dispatcher().dispatch(topic, new JsonRecord([["userId", "123"]]));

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

	it("reports the dispatch to the probe", async () => {
		await dispatcher().dispatch(topic, new JsonRecord([["userId", "123"]]));

		expect(probe.dispatchedTopics).toEqual([{ name: "user.created" }]);
	});

	it("publishes before reporting the dispatch to the probe", async () => {
		let publishedWhenProbed = -1;
		const recordingProbe: Probe = {
			dispatched: () => {
				publishedWhenProbed = broker.published.length;
			},
			dispatchFailed: () => {},
			processed: () => {},
			failed: () => {},
			ackFailed: () => {},
			deadLettered: () => {},
		};

		await dispatcher({ probe: recordingProbe }).dispatch(
			topic,
			new JsonRecord([["userId", "123"]]),
		);

		expect(publishedWhenProbed).toBe(1);
	});

	it("resolves after a successful publish even when the probe throws", async () => {
		const dispatched = dispatcher({ probe: new ThrowingProbe() }).dispatch(
			topic,
			new JsonRecord([["userId", "123"]]),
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

		it("snapshots the accepted payload bytes", async () => {
			const original = new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff);
			await dispatcher().dispatchEncoded(topic, original);

			original.fill(0);

			expect(publishedEnvelope().payload).toEqual(
				new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff),
			);
		});

		it("refuses a payload over the payload limit without publishing", async () => {
			const oversized = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			const dispatched = dispatcher().dispatchEncoded(topic, oversized);

			expect(await rejectionOf(dispatched)).toBeInstanceOf(FrameTooLargeError);
			expect(broker.published).toHaveLength(0);
		});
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

		it("names the id on an unknown outcome", async () => {
			const lost = new Error("publish response lost after storage");
			const billing = dispatcher({
				publisher: new FailingPublisher(lost),
				producer: "billing",
			});

			const dispatched = billing.dispatch(topic, "order", { id: "request:42" });

			expect(await rejectionOf(dispatched)).toBeInstanceOf(PublishOutcomeError);
			expect(await rejectionOf(dispatched)).toMatchObject({
				outcome: "unknown",
				eventId: { producer: "billing", value: "request:42" },
				cause: lost,
			});
		});
	});

	describe("when the publisher fails", () => {
		it("rejects with an unknown outcome caused by the publish error", async () => {
			const boom = new Error("broker down");

			const dispatched = dispatcher({
				publisher: new FailingPublisher(boom),
			}).dispatch(topic, new JsonRecord([["userId", "123"]]));

			expect(await rejectionOf(dispatched)).toBeInstanceOf(PublishOutcomeError);
			expect(await rejectionOf(dispatched)).toMatchObject({
				outcome: "unknown",
				cause: boom,
			});
		});

		it("reports a dispatch failure instead of a dispatch", async () => {
			const failing = dispatcher({
				publisher: new FailingPublisher(new Error("broker down")),
			});

			await Promise.allSettled([
				failing.dispatch(topic, new JsonRecord([["userId", "123"]])),
			]);

			expect(probe.dispatchFailedCalls).toEqual([
				{
					topic: { name: topic.name },
					error: { name: "Error", message: "broker down" },
				},
			]);
			expect(probe.dispatchedTopics).toHaveLength(0);
		});

		it("rejects with the publish error even when the probe throws", async () => {
			const boom = new Error("broker down");

			const dispatched = dispatcher({
				publisher: new FailingPublisher(boom),
				probe: new ThrowingProbe(),
			}).dispatch(topic, new JsonRecord([["userId", "123"]]));

			expect(await rejectionOf(dispatched)).toMatchObject({
				outcome: "unknown",
				cause: boom,
			});
		});
	});

	describe("when the codec only decodes", () => {
		it("refuses to encode a payload", async () => {
			const service = dispatcher({ codec: { decode: (bytes) => bytes } });

			const dispatched = service.dispatch(topic, Uint8Array.of(0xff));

			expect(await rejectionOf(dispatched)).toBeInstanceOf(
				InvalidFlumeConfigurationError,
			);
		});
	});

	describe("when the publish deadline is outside 100 to 10000 ms", () => {
		it.each([99, 10_001, 1_000.5, Number.NaN])(
			"refuses %p as its publish deadline",
			(publishDeadlineMs) => {
				const construct = () => dispatcher({ publishDeadlineMs });

				expect(construct).toThrow(
					expect.objectContaining({
						constructor: InvalidFlumeConfigurationError,
						field: "publishDeadlineMs",
					}),
				);
			},
		);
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

		function emitFrame(index: number, frameBytes: number): Promise<void> {
			return windowed.dispatchEncoded(
				topic,
				new Uint8Array(frameBytes - frameOverhead),
				{ id: `e-${String(index).padStart(2, "0")}` },
			);
		}

		function emitEvenFramesLeavingOne(): Promise<void>[] {
			return Array.from({ length: PUBLISH_WINDOW_MAX_COUNT - 1 }, (_, index) =>
				emitFrame(index, evenFrameBytes),
			);
		}

		function emitPayloads(count: number, payloadBytes: number) {
			return Array.from({ length: count }, (_, index) =>
				windowed.dispatchEncoded(topic, new Uint8Array(payloadBytes), {
					id: `e-${index}`,
				}),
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

		it("sends the 65th publish once a held publish settles", async () => {
			emitPayloads(PUBLISH_WINDOW_MAX_COUNT + 1, 1024);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends 65 1 KiB publishes and two 10-byte ones as held publishes settle, refusing none", async () => {
			const emits = [
				...emitPayloads(PUBLISH_WINDOW_MAX_COUNT + 1, 1024),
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
			const emits = emitPayloads(PUBLISH_WINDOW_MAX_COUNT + 1, 1024);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			broker.heldPublishes[0].fail(new Error("broker down"));
			await rejectionOf(emits[0]);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends a waiting publish that gets room 1 ms before the publish deadline", async () => {
			emitPayloads(PUBLISH_WINDOW_MAX_COUNT + 1, 1024);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			clock.advance(publishDeadlineMs - 1);
			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
		});

		it("sends a frame that exactly fills the remaining bytes", async () => {
			emitEvenFramesLeavingOne();

			emitFrame(PUBLISH_WINDOW_MAX_COUNT - 1, evenFrameBytes);
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

			expect(heldIds().at(-1)).toBe(`e-${PUBLISH_WINDOW_MAX_COUNT - 1}`);
		});

		it("sends a smaller later publish only after an earlier waiting one", async () => {
			emitEvenFramesLeavingOne();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT - 1);
			emitFrame(PUBLISH_WINDOW_MAX_COUNT - 1, evenFrameBytes + 1);
			emitFrame(PUBLISH_WINDOW_MAX_COUNT, frameOverhead);

			broker.heldPublishes[0].confirm();
			await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT + 1);

			expect(heldIds().slice(-2)).toEqual([
				`e-${PUBLISH_WINDOW_MAX_COUNT - 1}`,
				`e-${PUBLISH_WINDOW_MAX_COUNT}`,
			]);
		});

		describe("when no publish settles before the publish deadline", () => {
			it("refuses the 65th publish as window-full without sending it", async () => {
				const emits = emitPayloads(PUBLISH_WINDOW_MAX_COUNT + 1, 1024);
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(emits[PUBLISH_WINDOW_MAX_COUNT])).toEqual(
					expect.objectContaining({
						constructor: PublishOutcomeError,
						outcome: "refused",
						cause: "window-full",
					}),
				);
				expect(heldIds()).not.toContain(`e-${PUBLISH_WINDOW_MAX_COUNT}`);
			});

			it("refuses a frame one byte larger than the remaining bytes", async () => {
				emitEvenFramesLeavingOne();
				await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT - 1);

				const over = emitFrame(
					PUBLISH_WINDOW_MAX_COUNT - 1,
					evenFrameBytes + 1,
				);
				clock.advance(publishDeadlineMs);

				expect(await rejectionOf(over)).toMatchObject({ cause: "window-full" });
			});

			it.each([100, 10_000])(
				"refuses at a configured deadline of %d ms",
				async (deadlineMs) => {
					windowed = dispatcher({ publishDeadlineMs: deadlineMs });
					const emits = emitPayloads(PUBLISH_WINDOW_MAX_COUNT + 1, 1024);
					await broker.publishesHeld(PUBLISH_WINDOW_MAX_COUNT);

					clock.advance(deadlineMs);

					expect(
						await rejectionOf(emits[PUBLISH_WINDOW_MAX_COUNT]),
					).toMatchObject({
						cause: "window-full",
					});
				},
			);
		});
	});
});
