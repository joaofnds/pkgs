import { describe, expect, it } from "bun:test";
import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import {
	FrameTooLargeError,
	JsonCodec,
	JsonDecodingError,
	JsonEncodingError,
	PayloadTooLargeError,
} from "../index";
import { anError } from "../test-support/an-error";
import { encodedBy } from "../test-support/encoded-by";

const utf8 = new TextEncoder();

describe(JsonCodec, () => {
	const codec = new JsonCodec();
	const nestingText = `${"[".repeat(MAX_PAYLOAD_BYTES / 2)}${"]".repeat(MAX_PAYLOAD_BYTES / 2)}`;

	it("round-trips a plain object", () => {
		const value = { order: { id: "ord-1" }, tags: ["paid", "repeat"] };

		expect(codec.decode(encodedBy(codec, value))).toEqual(value);
	});

	it("round-trips multibyte UTF-8 content", () => {
		const value = { emoji: "🦴", accents: "áéíõ" };

		expect(codec.decode(encodedBy(codec, value))).toEqual(value);
	});

	it("writes JSON wire bytes into the destination", () => {
		const shared = [null, true, false, 0, 1.5e-25];
		const value = {
			'"\\\u0001': "\b\f\n\r\tá中🦴\uD800x\uDC00",
			a: shared,
			b: shared,
		};
		const expected = utf8.encode(JSON.stringify(value));
		const destination = new Uint8Array(expected.length + 1).fill(0xff);

		const written = codec.encodeInto(value, destination);

		expect(written).toBe(expected.length);
		expect(destination.subarray(0, written)).toEqual(expected);
	});

	it("leaves the destination past the written bytes untouched", () => {
		const value = { a: [null, true, 1.5e-25] };
		const length = utf8.encode(JSON.stringify(value)).length;
		const destination = new Uint8Array(length + 1).fill(0xff);

		const written = codec.encodeInto(value, destination);

		expect(destination[written]).toBe(0xff);
	});

	it.each([
		["a non-finite number", Infinity],
		["negative zero", -0],
		["a sparse array", new Array(3)],
		["a value with a serialization hook", { toJSON: () => "hooked" }],
		[
			"a getter",
			Object.defineProperty({}, "value", { enumerable: true, get: () => 1 }),
		],
		["a proxy", new Proxy({ a: 1 }, {})],
	])("writes what JSON.stringify writes for %s", (_, value) => {
		expect(encodedBy(codec, value)).toEqual(utf8.encode(JSON.stringify(value)));
	});

	it("fills the destination at the payload limit", () => {
		const value = "á".repeat(MAX_PAYLOAD_BYTES / 2 - 1);
		const destination = new Uint8Array(MAX_PAYLOAD_BYTES);

		const written = codec.encodeInto(value, destination);

		expect(written).toBe(destination.byteLength);
		expect(codec.decode(destination)).toBe(value);
	});

	it("encodes an array nested to the full payload bound", () => {
		const nested: unknown = JSON.parse(nestingText);

		expect(encodedBy(codec, nested)).toEqual(utf8.encode(nestingText));
	});

	it("decodes an array nested to the full payload bound", () => {
		const decoded = codec.decode(utf8.encode(nestingText));

		expect(JSON.stringify(decoded)).toBe(nestingText);
	});

	describe("when the payload does not fit", () => {
		it.each([
			["multibyte strings", "🦴", 5],
			["escaped strings", "\u0000", 7],
			["sparse arrays", new Array(10), 20],
		])("rejects %s", (_, value, capacity) => {
			const destination = new Uint8Array(capacity);

			expect(() => codec.encodeInto(value, destination)).toThrow(
				anError(PayloadTooLargeError, { maxBytes: capacity }),
			);
		});

		it("rejects payloads beyond the codec limit in larger destinations", () => {
			const value = "x".repeat(MAX_PAYLOAD_BYTES - 1);
			const destination = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			expect(() => codec.encodeInto(value, destination)).toThrow(
				anError(PayloadTooLargeError, { maxBytes: MAX_PAYLOAD_BYTES }),
			);
		});
	});

	describe("when the value has no JSON form", () => {
		it.each([
			["undefined", undefined],
			["a function", () => 1],
			["a symbol", Symbol("event")],
		])("rejects %s", (_, value) => {
			expect(() => encodedBy(codec, value)).toThrow(
				anError(JsonEncodingError, {
					message: "Cannot encode the payload as JSON",
				}),
			);
		});

		it.each([
			["a cycle", ((cycle: unknown[]) => cycle.push(cycle) && cycle)([])],
			["a bigint", 1n],
		])("rejects %s with the error JSON.stringify threw", (_, value) => {
			expect(() => encodedBy(codec, value)).toThrow(
				anError(JsonEncodingError, { cause: expect.any(TypeError) }),
			);
		});
	});

	describe("when the body is not a JSON payload", () => {
		it.each([
			["invalid UTF-8", Uint8Array.of(0x22, 0xff, 0x22), TypeError],
			["text that is not JSON", utf8.encode("{"), SyntaxError],
		])("rejects %s with the decoder's error", (_, body, cause) => {
			expect(() => codec.decode(body)).toThrow(
				anError(JsonDecodingError, { cause: expect.any(cause) }),
			);
		});

		it("leaves the text the parser quotes out of its message", () => {
			const body = utf8.encode("secret");

			expect(() => codec.decode(body)).toThrow(
				anError(JsonDecodingError, {
					message: "Cannot decode the payload as JSON",
				}),
			);
		});

		it("refuses a body beyond the codec limit", () => {
			const body = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			expect(() => codec.decode(body)).toThrow(
				anError(FrameTooLargeError, {
					size: MAX_PAYLOAD_BYTES + 1,
					maximum: MAX_PAYLOAD_BYTES,
				}),
			);
		});
	});
});
