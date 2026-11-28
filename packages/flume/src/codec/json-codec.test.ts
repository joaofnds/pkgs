import { describe, expect, it } from "bun:test";
import {
	JsonCodec,
	JsonDecodingError,
	JsonRecord,
	MAX_PAYLOAD_BYTES,
} from "../index";
import { JsonEncodingError } from "./json-encoding-error";
import { PayloadTooLargeError } from "./payload-too-large-error";

describe(JsonCodec, () => {
	const codec = new JsonCodec({ allowPlainObjects: true });
	const bounded = new JsonCodec();

	it("round-trips nested records through the default codec", () => {
		const payload = new JsonRecord([
			["order", new JsonRecord([["id", "ord-1"]])],
			["tags", ["paid", "repeat"]],
		]);
		expect(bounded.decode(bounded.encode(payload))).toEqual({
			order: { id: "ord-1" },
			tags: ["paid", "repeat"],
		});
	});

	it("refuses a plain record unless the caller opts into enumeration", () => {
		const payload = { order: "ord-1" };
		expect(() => bounded.encode(payload)).toThrow(JsonEncodingError);
		expect(codec.decode(codec.encode(payload))).toEqual(payload);
	});

	it("checks record width before reading entries", () => {
		const entries = new Array<readonly [string, unknown]>(100_000);
		let reads = 0;
		Object.defineProperty(entries, 0, {
			get() {
				reads++;
				return ["a", 1];
			},
		});

		expect(() =>
			bounded.encodeInto(new JsonRecord(entries), new Uint8Array(3)),
		).toThrow(PayloadTooLargeError);
		expect(reads).toBe(0);
	});

	it("rejects duplicate fields in an indexed record", () => {
		expect(() =>
			bounded.encode(
				new JsonRecord([
					["cents", 1],
					["cents", 2],
				]),
			),
		).toThrow(JsonEncodingError);
	});

	it("applies the same nesting bound to pre-encoded JSON and ignores braces in strings", () => {
		const utf8 = new TextEncoder();
		const nested = utf8.encode(`${"[".repeat(65)}0${"]".repeat(65)}`);
		expect(() => bounded.decode(nested)).toThrow(JsonDecodingError);

		const text = `escaped "[{${"[".repeat(65)}`;
		expect(bounded.decode(utf8.encode(JSON.stringify([text])))).toEqual([text]);
	});

	it("encodes to a Uint8Array", () => {
		expect(codec.encode({ a: 1 })).toBeInstanceOf(Uint8Array);
	});

	it("round-trips an object", () => {
		expect(codec.decode(codec.encode({ a: 1, b: ["x"] }))).toEqual({
			a: 1,
			b: ["x"],
		});
	});

	it("round-trips multibyte UTF-8 content", () => {
		const value = { emoji: "🦴", accents: "áéíõ" };

		expect(codec.decode(codec.encode(value))).toEqual(value);
	});

	it("writes JSON wire bytes into the destination", () => {
		const shared = [null, true, false, 0, 1.5e-25];
		const value = {
			'"\\\u0001': "\b\f\n\r\tá中🦴\uD800x\uDC00",
			a: shared,
			b: shared,
		};
		const expected = new TextEncoder().encode(JSON.stringify(value));
		const destination = new Uint8Array(expected.length + 1).fill(0xff);

		const written = codec.encodeInto(value, destination);

		expect(written).toBe(expected.length);
		expect(destination.subarray(0, written)).toEqual(expected);
		expect(destination[written]).toBe(0xff);
	});

	it("preserves signed zero", () => {
		expect(bounded.decode(bounded.encode(-0))).toBe(-0);
	});

	it("fills the destination at the payload limit", () => {
		const value = "á".repeat(MAX_PAYLOAD_BYTES / 2 - 1);
		const destination = new Uint8Array(MAX_PAYLOAD_BYTES);

		const written = codec.encodeInto(value, destination);

		expect(written).toBe(destination.byteLength);
		expect(codec.decode(destination)).toBe(value);
	});

	describe("when the payload does not fit", () => {
		it.each([
			["multibyte strings", "🦴", 5],
			["escaped strings", "\u0000", 7],
			["sparse arrays", new Array(10), 20],
		])("rejects %s", (_, value, capacity) => {
			const destination = new Uint8Array(capacity);

			expect(() => codec.encodeInto(value, destination)).toThrow(
				PayloadTooLargeError,
			);
		});

		it("rejects payloads beyond the codec limit in larger destinations", () => {
			const value = "x".repeat(MAX_PAYLOAD_BYTES - 1);
			const destination = new Uint8Array(MAX_PAYLOAD_BYTES + 1);

			expect(() => codec.encodeInto(value, destination)).toThrow(
				PayloadTooLargeError,
			);
		});
	});

	describe("when the input is outside the JSON traversal contract", () => {
		it("rejects cycles", () => {
			const cycle: unknown[] = [];
			cycle.push(cycle);

			expect(() => codec.encode(cycle)).toThrow(JsonEncodingError);
		});

		it("rejects deeply nested input", () => {
			const value = Array.from({ length: 65 }).reduce<unknown>(
				(child) => [child],
				null,
			);

			expect(() => codec.encode(value)).toThrow(JsonEncodingError);
		});

		it.each([
			["undefined", undefined],
			["non-finite numbers", Infinity],
			["bigints", 1n],
		])("rejects %s", (_, value) => {
			expect(() => codec.encode(value)).toThrow(JsonEncodingError);
		});

		it.each([
			[
				"a getter",
				(invoke: () => never) =>
					Object.defineProperty({}, "value", { enumerable: true, get: invoke }),
			],
			["a serialization hook", (invoke: () => never) => ({ toJSON: invoke })],
			[
				"a proxy trap",
				(invoke: () => never) => new Proxy({}, { getPrototypeOf: invoke }),
			],
		])("rejects %s without invoking it", (_, createValue) => {
			let invoked = false;
			const value = createValue(() => {
				invoked = true;
				throw new Error("Unexpected invocation");
			});

			expect(() => codec.encode(value)).toThrow(JsonEncodingError);
			expect(invoked).toBe(false);
		});
	});
});
