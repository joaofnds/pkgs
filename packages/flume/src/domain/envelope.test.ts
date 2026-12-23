import { describe, expect, it } from "bun:test";
import {
	EventId,
	FrameTooLargeError,
	InvalidEnvelopeError,
	InvalidEventIdError,
	InvalidNameError,
	UnsupportedEnvelopeVersionError,
} from "../index";
import { anError } from "../test-support/an-error";
import { Envelope } from "./envelope";
import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	TIMESTAMP_OFFSET,
	VERSION,
} from "./envelope-format";
import { MAX_LIVE_FRAME_BYTES } from "./frame-limits";

describe(Envelope, () => {
	const id = new EventId({ producer: "billing", value: "evt" });

	function frameWithIdentity({
		producer,
		value,
	}: {
		readonly producer: string;
		readonly value: string;
	}): Uint8Array {
		const encoder = new TextEncoder();
		const producerBytes = encoder.encode(producer);
		const valueBytes = encoder.encode(value);
		const headerLength =
			FIXED_HEADER_BYTES + producerBytes.length + valueBytes.length;
		const frame = new Uint8Array(headerLength);
		const view = new DataView(frame.buffer);

		view.setUint8(0, VERSION);
		view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
		view.setUint16(PRODUCER_LENGTH_OFFSET, producerBytes.length);
		view.setUint16(ID_LENGTH_OFFSET, valueBytes.length);
		frame.set(producerBytes, FIXED_HEADER_BYTES);
		frame.set(valueBytes, FIXED_HEADER_BYTES + producerBytes.length);

		return frame;
	}

	function emptyFrame(): Uint8Array {
		return new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: new Uint8Array(),
		}).toBytes();
	}
	it("round-trips version, dispatchedAt, and payload", () => {
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");
		const payload = new Uint8Array([1, 2, 3]);

		const parsed = Envelope.parse(
			new Envelope({ id, dispatchedAt, payload }).toBytes(),
		);

		expect(parsed.version).toBe(3);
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

		expect(parsed.version).toBe(3);
		expect(parsed.dispatchedAt).toEqual(dispatchedAt);
		expect(parsed.payload).toEqual(new Uint8Array());
	});

	it("writes the version, header length, time, identity lengths and payload length before the identity and the payload", () => {
		const envelope = new Envelope({
			id: new EventId({ producer: "p", value: "e" }),
			dispatchedAt: new Date(1500),
			payload: Uint8Array.of(0xff),
		});

		expect(envelope.toBytes().toHex()).toBe(
			"03001340977000000000000001000100017065ff",
		);
	});

	it("reads a frame carrying a header field it does not know", () => {
		const bytes = Uint8Array.fromHex(
			"030017409770000000000000010001000170650a0b0c0dff",
		);

		const envelope = Envelope.parse(bytes);

		expect(envelope.id).toEqual(new EventId({ producer: "p", value: "e" }));
		expect(envelope.dispatchedAt).toEqual(new Date(1500));
		expect(envelope.payload).toEqual(Uint8Array.of(0xff));
	});

	it.each([
		["an earlier", "02"],
		["a later", "04"],
	])("refuses a frame of %s version as unsupported", (_, version) => {
		const bytes = Uint8Array.fromHex(
			`${version}001340977000000000000001000100017065ff`,
		);

		expect(() => Envelope.parse(bytes)).toThrow(
			anError(UnsupportedEnvelopeVersionError, {
				version: Number.parseInt(version, 16),
			}),
		);
	});

	it.each([
		["with no bytes", "", "version"],
		["cut inside the fixed header", "0300134097", "header length"],
		[
			"cut inside the identity",
			"0300134097700000000000000100010001",
			"payload length",
		],
		[
			"cut inside the payload",
			"03001340977000000000000001000100027065ff",
			"payload length",
		],
		[
			"running past its payload",
			"03001340977000000000000001000100017065ff00",
			"payload length",
		],
		[
			"whose header length runs past the frame",
			"03001840977000000000000001000100017065ff",
			"payload length",
		],
		[
			"whose header length ends inside the identity",
			"03001240977000000000000001000100027065ff",
			"identity length",
		],
	])("refuses as invalid a frame %s, naming its %s", (_, hex, field) => {
		expect(() => Envelope.parse(Uint8Array.fromHex(hex))).toThrow(
			anError(InvalidEnvelopeError, { field }),
		);
	});

	it("rejects oversized input", () => {
		expect(() =>
			Envelope.parse(new Uint8Array(MAX_LIVE_FRAME_BYTES + 1)),
		).toThrow(
			anError(FrameTooLargeError, {
				size: MAX_LIVE_FRAME_BYTES + 1,
				maximum: MAX_LIVE_FRAME_BYTES,
			}),
		);
	});

	it.each([
		["not a number", Number.NaN],
		["fractional", 42.5],
		["past the date range", 8.64e15 + 1],
		["before the date range", -8.64e15 - 1],
	])("rejects a timestamp that is %s", (_, time) => {
		const frame = emptyFrame();
		new DataView(frame.buffer).setFloat64(TIMESTAMP_OFFSET, time);

		expect(() => Envelope.parse(frame)).toThrow(
			anError(InvalidEnvelopeError, { field: "timestamp" }),
		);
	});

	it.each([
		["the latest", 8.64e15],
		["the earliest", -8.64e15],
	])("reads %s time a date can hold", (_, time) => {
		const frame = emptyFrame();
		new DataView(frame.buffer).setFloat64(TIMESTAMP_OFFSET, time);

		expect(Envelope.parse(frame).dispatchedAt.getTime()).toBe(time);
	});

	it("refuses to frame an invalid date", () => {
		const invalid = new Envelope({
			id,
			dispatchedAt: new Date(Number.NaN),
			payload: new Uint8Array(),
		});

		expect(() => invalid.toBytes()).toThrow(
			anError(InvalidEnvelopeError, { field: "timestamp" }),
		);
	});

	it.each<[string, string, string, abstract new (...args: never[]) => Error]>([
		["an uppercase producer", "Billing", "order-42", InvalidNameError],
		[
			"a producer led by a byte order mark",
			"\uFEFFbilling",
			"order-42",
			InvalidNameError,
		],
		["a 65-character producer", "a".repeat(65), "order-42", InvalidNameError],
		["an event id with a space", "billing", "order 42", InvalidEventIdError],
	])(
		"refuses a frame carrying %s, naming its identity",
		(_, producer, value, cause) => {
			const frame = frameWithIdentity({ producer, value });

			expect(() => Envelope.parse(frame)).toThrow(
				anError(InvalidEnvelopeError, {
					field: "identity",
					cause: anError(cause),
				}),
			);
		},
	);

	it("rejects a payload whose size disagrees with its header", () => {
		const bytes = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: Uint8Array.of(1, 2),
		}).toBytes();

		expect(() => Envelope.parse(bytes.subarray(0, bytes.length - 1))).toThrow(
			anError(InvalidEnvelopeError, { field: "payload length" }),
		);
	});
});
