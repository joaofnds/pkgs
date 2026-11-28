import { describe, expect, it } from "bun:test";
import {
	Envelope,
	EventId,
	FrameTooLargeError,
	InvalidEnvelopeError,
	MAX_LIVE_FRAME_BYTES,
	TruncatedEnvelopeError,
	UnsupportedEnvelopeVersionError,
} from "../index";

describe(Envelope, () => {
	const id = new EventId({ producer: "prod:é", value: "\uFEFFevt" });
	it("round-trips version, dispatchedAt, and payload", () => {
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");
		const payload = new Uint8Array([1, 2, 3]);

		const parsed = Envelope.parse(
			new Envelope({ id, dispatchedAt, payload }).toBytes(),
		);

		expect(parsed.version).toBe(2);
		expect(parsed.id.key()).toBe(id.key());
		expect(parsed.dispatchedAt).toEqual(dispatchedAt);
		expect(parsed.payload).toEqual(payload);
	});

	it("preserves a non-UTF-8 payload byte for byte", () => {
		const payload = new Uint8Array([0xff, 0xfe, 0x00, 0x10, 0x7f, 0x80]);

		const parsed = Envelope.parse(
			new Envelope({ id, dispatchedAt: new Date(0), payload }).toBytes(),
		);

		expect(parsed.payload).toEqual(payload);
	});

	it("round-trips a header-only frame with an empty payload", () => {
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");

		const parsed = Envelope.parse(
			new Envelope({ id, dispatchedAt, payload: new Uint8Array() }).toBytes(),
		);

		expect(parsed.version).toBe(2);
		expect(parsed.dispatchedAt).toEqual(dispatchedAt);
		expect(parsed.payload).toEqual(new Uint8Array());
	});

	it("uses wire version 2", () => {
		const envelope = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: new Uint8Array(),
		});

		expect(envelope.version).toBe(2);
	});

	it("rejects a frame too short to hold the header", () => {
		expect(() => Envelope.parse(new Uint8Array([1, 0, 0]))).toThrow(
			TruncatedEnvelopeError,
		);
	});

	it("rejects an unsupported version", () => {
		const frame = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: new Uint8Array(),
		}).toBytes();
		frame[0] = 1;

		expect(() => Envelope.parse(frame)).toThrow(
			UnsupportedEnvelopeVersionError,
		);
	});

	it("rejects oversized input", () => {
		expect(() =>
			Envelope.parse(new Uint8Array(MAX_LIVE_FRAME_BYTES + 1)),
		).toThrow(FrameTooLargeError);
	});

	it("reads the v2 wire representation independently of the current writer", () => {
		const bytes = Uint8Array.fromHex(
			"024097700000000000000100010001a0c59ce87065ff",
		);
		const envelope = Envelope.parse(bytes);

		expect(envelope.id).toEqual(new EventId({ producer: "p", value: "e" }));
		expect(envelope.dispatchedAt).toEqual(new Date(1500));
		expect(envelope.payload).toEqual(Uint8Array.of(0xff));
		expect(envelope.toBytes()).toEqual(bytes);
	});

	it("rejects invalid timestamps and identity bounds", () => {
		const frame = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: new Uint8Array(),
		}).toBytes();
		const badTime = frame.slice();
		new DataView(badTime.buffer).setFloat64(1, Number.NaN);
		expect(() => Envelope.parse(badTime)).toThrow(InvalidEnvelopeError);

		const badLength = frame.slice();
		new DataView(badLength.buffer).setUint16(9, 257);
		expect(() => Envelope.parse(badLength)).toThrow(InvalidEnvelopeError);
	});

	it("rejects a payload whose size disagrees with its header", () => {
		const bytes = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: Uint8Array.of(1, 2),
		}).toBytes();

		expect(() => Envelope.parse(bytes.subarray(0, bytes.length - 1))).toThrow(
			InvalidEnvelopeError,
		);
	});

	it("rejects same-length corruption of the encoded payload", () => {
		const bytes = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: Uint8Array.of(1, 2),
		}).toBytes();
		bytes[bytes.length - 1] = 3;

		expect(() => Envelope.parse(bytes)).toThrow(InvalidEnvelopeError);
	});
});
