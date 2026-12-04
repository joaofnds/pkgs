import { describe, expect, it } from "bun:test";
import {
	Envelope,
	EventId,
	FrameTooLargeError,
	InvalidEnvelopeError,
	MAX_LIVE_FRAME_BYTES,
	UnsupportedEnvelopeVersionError,
} from "../index";

describe(Envelope, () => {
	const id = new EventId({ producer: "\uFEFFprod:é", value: "evt" });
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
			new UnsupportedEnvelopeVersionError(Number.parseInt(version, 16)),
		);
	});

	it.each([
		["with no bytes", ""],
		["cut inside the fixed header", "0300134097"],
		["cut inside the identity", "0300134097700000000000000100010001"],
		["cut inside the payload", "03001340977000000000000001000100027065ff"],
		["running past its payload", "03001340977000000000000001000100017065ff00"],
		[
			"whose header length runs past the frame",
			"03001840977000000000000001000100017065ff",
		],
		[
			"whose header length ends inside the identity",
			"03001240977000000000000001000100027065ff",
		],
	])("refuses as invalid a frame %s", (_, hex) => {
		expect(() => Envelope.parse(Uint8Array.fromHex(hex))).toThrow(
			InvalidEnvelopeError,
		);
	});

	it("rejects oversized input", () => {
		expect(() =>
			Envelope.parse(new Uint8Array(MAX_LIVE_FRAME_BYTES + 1)),
		).toThrow(FrameTooLargeError);
	});

	it("rejects invalid timestamps and identity bounds", () => {
		const frame = new Envelope({
			id,
			dispatchedAt: new Date(0),
			payload: new Uint8Array(),
		}).toBytes();
		const badTime = frame.slice();
		new DataView(badTime.buffer).setFloat64(3, Number.NaN);
		expect(() => Envelope.parse(badTime)).toThrow(InvalidEnvelopeError);

		const badLength = frame.slice();
		new DataView(badLength.buffer).setUint16(11, 257);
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
});
