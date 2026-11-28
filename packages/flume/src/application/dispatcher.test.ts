import { beforeEach, describe, expect, it } from "bun:test";
import {
	type Bytes,
	Dispatcher,
	Envelope,
	FrameTooLargeError,
	InvalidFlumeConfigurationError,
	JsonCodec,
	JsonRecord,
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	type Probe,
	PublishAdmissionError,
	type Publisher,
	type PublishReservation,
	PublishWindow,
	Topic,
} from "../index";
import { RawBytesCodec } from "../test-support/raw-bytes-codec";
import { ThrowingProbe } from "../test-support/throwing-probe";
import { FakeBroker } from "../testing/fake-broker";
import { FakeClock } from "../testing/fake-clock";
import { FakeProbe } from "../testing/fake-probe";

class FailingPublisher implements Publisher {
	constructor(private readonly error: Error) {}

	publish(_topic: Topic, _body: Bytes): Promise<void> {
		return Promise.reject(this.error);
	}
}

describe(Dispatcher, () => {
	const topic = new Topic("user.created");
	let broker: FakeBroker;
	let codec: JsonCodec;
	let clock: FakeClock;
	let probe: FakeProbe;

	beforeEach(() => {
		broker = new FakeBroker();
		codec = new JsonCodec();
		clock = new FakeClock(new Date("2026-06-18T12:00:00.000Z"));
		probe = new FakeProbe();
	});

	function dispatcher(withProbe: Probe = probe): Dispatcher {
		return new Dispatcher(broker, codec, clock, withProbe, {
			producer: "test",
		});
	}

	it("publishes a framed envelope carrying the encoded payload", async () => {
		await dispatcher().dispatch(topic, new JsonRecord([["userId", "123"]]));

		expect(broker.published).toHaveLength(1);
		const envelope = Envelope.parse(broker.published[0].body);
		expect(codec.decode(envelope.payload)).toEqual({ userId: "123" });
		expect(broker.published[0].topic.name).toBe("user.created");
	});

	it("keeps a caller ID after a lost publish response and scopes it to the producer", async () => {
		const lostResponse = new Error("publish response lost after storage");
		const publisher: Publisher = {
			async publish(topic, body) {
				await broker.publish(topic, body);
				if (broker.published.length === 1) throw lostResponse;
			},
		};
		const billing = new Dispatcher(publisher, codec, clock, probe, {
			producer: "billing",
		});
		const shipping = new Dispatcher(broker, codec, clock, probe, {
			producer: "shipping",
		});
		await expect(
			billing.dispatch(topic, new JsonRecord([["userId", "123"]]), {
				id: "request:42",
			}),
		).rejects.toMatchObject({
			outcome: "unknown",
			eventId: { producer: "billing", value: "request:42" },
			cause: lostResponse,
		});
		await billing.dispatch(topic, new JsonRecord([["userId", "123"]]), {
			id: "request:42",
		});
		await shipping.dispatch(topic, new JsonRecord([["userId", "123"]]), {
			id: "request:42",
		});

		const [first, retry, other] = broker.published.map(({ body }) =>
			Envelope.parse(body),
		);
		expect(first.id.producer).toBe("billing");
		expect(first.id.value).toBe("request:42");
		expect(first.id.key()).toBe(retry.id.key());
		expect(first.id.key()).not.toBe(other.id.key());
	});

	it.each([null, false, { timeoutMs: 100 }])(
		"rejects unsupported facade admission %p with and without a broker window",
		(admission) => {
			for (const publishWindow of [undefined, new PublishWindow()]) {
				expect(
					() =>
						new Dispatcher(
							{ publishWindow, publish: async () => {} },
							codec,
							clock,
							probe,
							{
								producer: "billing",
								admission: admission as never,
							},
						),
				).toThrow(InvalidFlumeConfigurationError);
			}
		},
	);

	it("can send a small event through the minimum shared byte window", async () => {
		const publishWindow = new PublishWindow({ maxBytes: MAX_LIVE_FRAME_BYTES });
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
		const producer = new Dispatcher(publisher, codec, clock, probe, {
			producer: "billing",
		});

		await producer.dispatch(topic, "ok");

		expect(frames).toHaveLength(1);
		expect(publishWindow.snapshot()).toEqual({ count: 0, bytes: 0 });
	});

	it("keeps one shared publish charged after an unknown outcome until the transport releases it", async () => {
		const window = new PublishWindow({ maxCount: 1 });
		const sent = new Error("reply lost");
		const copies: PublishReservation[] = [];
		const publisher: Publisher = {
			publishWindow: window,
			async publish(_topic, body, staged) {
				copies.push(window.transport(body.byteLength, staged));
				throw sent;
			},
		};
		const first = new Dispatcher(publisher, codec, clock, probe, {
			producer: "billing",
			createEventId: () => "generated",
		});
		const second = new Dispatcher(publisher, codec, clock, probe, {
			producer: "receipts",
		});

		await expect(first.dispatch(topic, "order")).rejects.toMatchObject({
			outcome: "unknown",
			eventId: { producer: "billing", value: "generated" },
			cause: sent,
		});
		await expect(second.dispatch(topic, "receipt")).rejects.toBeInstanceOf(
			PublishAdmissionError,
		);
		expect(copies).toHaveLength(1);

		copies[0].release();
		expect(window.snapshot()).toEqual({ count: 0, bytes: 0 });
	});

	it.each([
		["count", { maxCount: 1, maxBytes: MAX_LIVE_FRAME_BYTES * 2 }],
		["bytes", { maxCount: 2, maxBytes: MAX_LIVE_FRAME_BYTES }],
	] as const)(
		"refuses before encoding when %s credits are full",
		async (_, admission) => {
			const held = Promise.withResolvers<void>();
			let sends = 0;
			const pending = new Dispatcher(
				{ publish: () => (++sends === 1 ? held.promise : Promise.resolve()) },
				codec,
				clock,
				probe,
				{ producer: "test", admission },
			);
			const first = pending.dispatch(
				topic,
				new JsonRecord([["payload", "held"]]),
			);
			try {
				await expect(pending.dispatch(topic, undefined)).rejects.toThrow(
					PublishAdmissionError,
				);
				expect(sends).toBe(1);
			} finally {
				held.resolve();
				await first;
			}
			await pending.dispatch(topic, new JsonRecord([["payload", "released"]]));
			expect(sends).toBe(2);
		},
	);

	it("refuses oversized encoded payloads and snapshots accepted bytes", async () => {
		const service = dispatcher();
		await expect(
			service.dispatchEncoded(topic, new Uint8Array(MAX_PAYLOAD_BYTES + 1)),
		).rejects.toThrow(FrameTooLargeError);
		expect(broker.published).toHaveLength(0);

		const original = new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff);
		await service.dispatchEncoded(topic, original);
		original.fill(0);
		expect(Envelope.parse(broker.published[0].body).payload).toEqual(
			new Uint8Array(MAX_PAYLOAD_BYTES).fill(0xff),
		);
	});

	it("supports pre-encoded publishing with a decode-only codec", async () => {
		const service = new Dispatcher(
			broker,
			{ decode: (bytes) => bytes },
			clock,
			probe,
			{ producer: "test" },
		);
		const bytes = Uint8Array.of(0xff, 0, 0xfe);
		await expect(service.dispatch(topic, bytes)).rejects.toThrow(
			InvalidFlumeConfigurationError,
		);
		await service.dispatchEncoded(topic, bytes);

		expect(broker.published).toHaveLength(1);
		expect(Envelope.parse(broker.published[0].body).payload).toEqual(bytes);
	});

	it("dispatches arbitrary bytes from a bounded custom codec", async () => {
		const service = new Dispatcher(broker, new RawBytesCodec(), clock, probe, {
			producer: "test",
		});
		const bytes = Uint8Array.of(0xff, 0, 0xfe);
		await service.dispatch(topic, bytes);

		expect(Envelope.parse(broker.published[0].body).payload).toEqual(bytes);
	});

	it("stamps dispatchedAt from the injected clock", async () => {
		await dispatcher().dispatch(topic, new JsonRecord([["userId", "123"]]));

		const envelope = Envelope.parse(broker.published[0].body);
		expect(envelope.dispatchedAt).toEqual(new Date("2026-06-18T12:00:00.000Z"));
	});

	it("reports the dispatch to the probe", async () => {
		await dispatcher().dispatch(topic, new JsonRecord([["userId", "123"]]));

		expect(probe.dispatchedTopics).toHaveLength(1);
		expect(probe.dispatchedTopics[0].name).toBe("user.created");
	});

	it("reports a dispatch failure and rethrows when the publisher throws", async () => {
		const boom = new Error("broker down");
		const failing = new Dispatcher(
			new FailingPublisher(boom),
			codec,
			clock,
			probe,
			{ producer: "test" },
		);

		await expect(
			failing.dispatch(topic, new JsonRecord([["userId", "123"]])),
		).rejects.toMatchObject({ outcome: "unknown", cause: boom });

		expect(probe.dispatchFailedCalls).toEqual([
			{
				topic: { name: topic.name },
				error: { name: "Error", message: "broker down" },
			},
		]);
		expect(probe.dispatchedTopics).toHaveLength(0);
	});

	it("rejects with the publish error even when the probe throws on the failure", async () => {
		const boom = new Error("broker down");
		const failing = new Dispatcher(
			new FailingPublisher(boom),
			codec,
			clock,
			new ThrowingProbe(),
			{ producer: "test" },
		);

		await expect(
			failing.dispatch(topic, new JsonRecord([["userId", "123"]])),
		).rejects.toMatchObject({ outcome: "unknown", cause: boom });
	});

	it("resolves after a successful publish even when the probe throws", async () => {
		await expect(
			dispatcher(new ThrowingProbe()).dispatch(
				topic,
				new JsonRecord([["userId", "123"]]),
			),
		).resolves.toBeUndefined();
		expect(broker.published).toHaveLength(1);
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

		await dispatcher(recordingProbe).dispatch(
			topic,
			new JsonRecord([["userId", "123"]]),
		);

		expect(publishedWhenProbed).toBe(1);
	});
});
