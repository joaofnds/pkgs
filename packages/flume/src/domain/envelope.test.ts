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
import { envelopeBytes } from "../test-support/envelope-bytes";
import { frameWithIdentity } from "../test-support/frame-with-identity";
import { Envelope } from "./envelope";
import { TIMESTAMP_OFFSET } from "./envelope-format";
import { MAX_LIVE_FRAME_BYTES, MAX_PAYLOAD_BYTES } from "./frame-limits";

describe(Envelope, () => {
	const id = new EventId({ producer: "billing", value: "evt" });

	it("round-trips its id, time and payload", () => {
		const dispatchedAt = new Date("2026-06-18T00:00:00.000Z");
		const payload = new Uint8Array([1, 2, 3]);

		const parsed = Envelope.parse(
			new Envelope({ id, dispatchedAt, payload }).toBytes(),
		);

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
		["the latest", 8.64e15],
		["the earliest", -8.64e15],
	])("reads %s time a date can hold", (_, time) => {
		const frame = envelopeBytes(id, new Uint8Array());
		new DataView(frame.buffer).setFloat64(TIMESTAMP_OFFSET, time);

		expect(Envelope.parse(frame).dispatchedAt.getTime()).toBe(time);
	});

	describe("when a driver writes over the buffer it was read from", () => {
		it("keeps its payload", () => {
			const payload = Uint8Array.of(1, 2, 3);
			const received = Buffer.from(envelopeBytes(id, payload));

			const parsed = Envelope.parse(received);
			received.fill(0);

			expect(parsed.payload).toEqual(payload);
		});
	});

	describe("when a frame has a version it does not read", () => {
		it.each([
			["an earlier", "02"],
			["a later", "04"],
		])("refuses %s version as unsupported", (_, version) => {
			const bytes = Uint8Array.fromHex(
				`${version}001340977000000000000001000100017065ff`,
			);

			expect(() => Envelope.parse(bytes)).toThrow(
				anError(UnsupportedEnvelopeVersionError, {
					version: Number.parseInt(version, 16),
				}),
			);
		});
	});

	describe("when a frame's lengths disagree with its bytes", () => {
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
		])("refuses one %s, naming its %s", (_, hex, field) => {
			expect(() => Envelope.parse(Uint8Array.fromHex(hex))).toThrow(
				anError(InvalidEnvelopeError, { field }),
			);
		});
	});

	describe("when a frame is past its size bound", () => {
		it("rejects it", () => {
			expect(() =>
				Envelope.parse(new Uint8Array(MAX_LIVE_FRAME_BYTES + 1)),
			).toThrow(
				anError(FrameTooLargeError, {
					size: MAX_LIVE_FRAME_BYTES + 1,
					maximum: MAX_LIVE_FRAME_BYTES,
				}),
			);
		});
	});

	describe("when a frame's timestamp is no date", () => {
		it.each([
			["not a number", Number.NaN],
			["fractional", 42.5],
			["past the date range", 8.64e15 + 1],
			["before the date range", -8.64e15 - 1],
		])("rejects a timestamp that is %s", (_, time) => {
			const frame = envelopeBytes(id, new Uint8Array());
			new DataView(frame.buffer).setFloat64(TIMESTAMP_OFFSET, time);

			expect(() => Envelope.parse(frame)).toThrow(
				anError(InvalidEnvelopeError, { field: "timestamp" }),
			);
		});
	});

	describe("when a frame's identity breaks a name rule", () => {
		it.each<[string, string, string, abstract new (...args: never[]) => Error]>(
			[
				["an uppercase producer", "Billing", "order-42", InvalidNameError],
				[
					"a producer led by a byte order mark",
					"\uFEFFbilling",
					"order-42",
					InvalidNameError,
				],
				[
					"a 65-character producer",
					"a".repeat(65),
					"order-42",
					InvalidNameError,
				],
				[
					"an event id with a space",
					"billing",
					"order 42",
					InvalidEventIdError,
				],
			],
		)("refuses %s, naming the identity", (_, producer, value, cause) => {
			const frame = frameWithIdentity({ producer, value });

			expect(() => Envelope.parse(frame)).toThrow(
				anError(InvalidEnvelopeError, {
					field: "identity",
					cause: anError(cause),
				}),
			);
		});
	});

	describe("when a frame's event id is not UTF-8", () => {
		it("refuses it, naming the identity", () => {
			const frame = frameWithIdentity({ producer: "billing", value: "order" });
			frame[frame.byteLength - 1] = 0xff;

			expect(() => Envelope.parse(frame)).toThrow(
				anError(InvalidEnvelopeError, { field: "identity" }),
			);
		});
	});

	describe("when constructed with an invalid date", () => {
		it("refuses it", () => {
			const dispatchedAt = new Date(Number.NaN);

			expect(
				() => new Envelope({ id, dispatchedAt, payload: new Uint8Array() }),
			).toThrow(anError(InvalidEnvelopeError, { field: "timestamp" }));
		});
	});

	describe("when constructed with a payload past its limit", () => {
		it("refuses it", () => {
			const payload = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			expect(
				() => new Envelope({ id, dispatchedAt: new Date(0), payload }),
			).toThrow(
				anError(FrameTooLargeError, {
					size: MAX_PAYLOAD_BYTES + 1,
					maximum: MAX_PAYLOAD_BYTES,
				}),
			);
		});
	});
});
