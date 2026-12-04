import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	type Bytes,
	type Codec,
	Dispatcher,
	Envelope,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	type Probe,
	type PublishAdmission,
	PublishAdmissionError,
	type Publisher,
	PublishOutcomeError,
	type PublishReservation,
	PublishWindow,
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

class GatedPublisher implements Publisher {
	readonly sent: Bytes[] = [];
	private readonly gate = Promise.withResolvers<void>();

	async publish(_topic: Topic, body: Bytes): Promise<void> {
		this.sent.push(body);
		if (this.sent.length === 1) await this.gate.promise;
	}

	open(): void {
		this.gate.resolve();
	}
}

class ReplyLosingPublisher implements Publisher {
	readonly publishWindow: PublishWindow;
	readonly transports: PublishReservation[] = [];

	constructor(
		clock: FakeClock,
		private readonly lost: Error,
	) {
		this.publishWindow = new PublishWindow(clock, { maxCount: 1 });
	}

	async publish(
		_topic: Topic,
		body: Bytes,
		staged?: PublishReservation,
	): Promise<void> {
		this.transports.push(this.publishWindow.transport(body.byteLength, staged));
		throw this.lost;
	}
}

describe(Dispatcher, () => {
	const topic = new Topic("user.created");
	const admissionTimeoutMs = 5_000;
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
			admission?: PublishAdmission;
		} = {},
	): Dispatcher {
		return new Dispatcher(
			props.publisher ?? broker,
			props.codec ?? codec,
			clock,
			random,
			props.probe ?? probe,
			{ producer: props.producer ?? "test", admission: props.admission },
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

	it("sends a small event through the minimum shared byte window", async () => {
		const publishWindow = new PublishWindow(clock, {
			maxBytes: MAX_LIVE_FRAME_BYTES,
		});
		const frames: Bytes[] = [];
		const publisher: Publisher = {
			publishWindow,
			async publish(_topic, body, staged) {
				const request = publishWindow.transport(
					2 * (body.byteLength + 160),
					staged,
				);
				frames.push(Uint8Array.from(body));
				request.release();
			},
		};

		await dispatcher({ publisher }).dispatch(topic, "ok");

		expect(frames).toHaveLength(1);
		expect(publishWindow.snapshot()).toEqual({ count: 0, bytes: 0 });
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

	describe("when the admission deadline passes while encoding", () => {
		it("refuses the publish without sending it", async () => {
			const slowCodec: Codec = {
				encodeInto: (value, destination) => {
					clock.advance(admissionTimeoutMs);
					return codec.encodeInto(value, destination);
				},
				decode: (bytes) => codec.decode(bytes),
			};

			const dispatched = dispatcher({ codec: slowCodec }).dispatch(
				topic,
				"order",
			);

			expect(await rejectionOf(dispatched)).toBeInstanceOf(PublishOutcomeError);
			expect(await rejectionOf(dispatched)).toMatchObject({
				outcome: "refused",
			});
			expect(broker.published).toHaveLength(0);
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

	describe.each([
		["count", { maxCount: 1, maxBytes: MAX_LIVE_FRAME_BYTES * 2 }],
		["bytes", { maxCount: 2, maxBytes: MAX_LIVE_FRAME_BYTES }],
	] as const)("when %s credits are full", (_, admission) => {
		let publisher: GatedPublisher;
		let limited: Dispatcher;
		let held: Promise<void>;

		beforeEach(() => {
			publisher = new GatedPublisher();
			limited = dispatcher({ publisher, admission });
			held = limited.dispatch(topic, new JsonRecord([["payload", "held"]]));
		});

		afterEach(async () => {
			publisher.open();
			await held;
		});

		it("refuses before encoding", async () => {
			const refused = limited.dispatch(topic, undefined);

			expect(await rejectionOf(refused)).toBeInstanceOf(PublishAdmissionError);
			expect(publisher.sent).toHaveLength(1);
		});

		it("admits a dispatch once the held publish settles", async () => {
			publisher.open();
			await held;

			await limited.dispatch(topic, new JsonRecord([["payload", "released"]]));

			expect(publisher.sent).toHaveLength(2);
		});
	});

	describe("when a shared window holds a publish whose outcome is unknown", () => {
		let publisher: ReplyLosingPublisher;

		beforeEach(async () => {
			publisher = new ReplyLosingPublisher(clock, new Error("reply lost"));
			await Promise.allSettled([
				dispatcher({ publisher, producer: "billing" }).dispatch(topic, "order"),
			]);
		});

		it("refuses another producer's dispatch", async () => {
			const refused = dispatcher({ publisher, producer: "receipts" }).dispatch(
				topic,
				"receipt",
			);

			expect(await rejectionOf(refused)).toBeInstanceOf(PublishAdmissionError);
		});

		it("frees the window once the transport releases the publish", () => {
			publisher.transports[0].release();

			expect(publisher.publishWindow.snapshot()).toEqual({
				count: 0,
				bytes: 0,
			});
		});
	});
});
