import { describe, expect, it } from "bun:test";
import {
	Envelope,
	EventId,
	FrameTooLargeError,
	InvalidEnvelopeError,
	MAX_LIVE_FRAME_BYTES,
	UnsupportedEnvelopeVersionError,
} from "../index";
import { anError } from "../test-support/an-error";

describe(Envelope, () => {
	const id = new EventId({ producer: "\uFEFFprod:é", value: "evt" });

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

	it("rejects a timestamp that is not a date", () => {
		const frame = emptyFrame();
		new DataView(frame.buffer).setFloat64(3, Number.NaN);

		expect(() => Envelope.parse(frame)).toThrow(
			anError(InvalidEnvelopeError, { field: "timestamp" }),
		);
	});

	it("rejects an identity part longer than its bound", () => {
		const frame = emptyFrame();
		new DataView(frame.buffer).setUint16(11, 257);

		expect(() => Envelope.parse(frame)).toThrow(
			anError(InvalidEnvelopeError, { field: "identity length" }),
		);
	});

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
