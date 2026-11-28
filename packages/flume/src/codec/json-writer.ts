import { types } from "node:util";
import { MAX_CONTAINER_DEPTH } from "./json-depth";
import { JsonEncodingError } from "./json-encoding-error";
import { JsonEntry, JsonRecord } from "./json-record";
import { PayloadTooLargeError } from "./payload-too-large-error";

const ESCAPES = new Map([
	[0x08, "\\b"],
	[0x09, "\\t"],
	[0x0a, "\\n"],
	[0x0c, "\\f"],
	[0x0d, "\\r"],
	[0x22, '\\"'],
	[0x5c, "\\\\"],
]);

export class JsonWriter {
	private offset = 0;
	private readonly ancestors = new Set<object>();

	constructor(
		private readonly destination: Uint8Array,
		private readonly allowPlainObjects: boolean,
	) {}

	write(value: unknown): number {
		this.writeValue(value);

		return this.offset;
	}

	private writeValue(value: unknown): void {
		if (value === null) {
			this.writeAscii("null");
			return;
		}

		switch (typeof value) {
			case "boolean":
				this.writeAscii(value ? "true" : "false");
				return;
			case "number":
				if (!Number.isFinite(value)) throw new JsonEncodingError("unsupported");
				this.writeAscii(Object.is(value, -0) ? "-0" : value.toString());
				return;
			case "string":
				this.writeString(value);
				return;
			case "object":
				this.writeContainer(value);
				return;
			default:
				throw new JsonEncodingError("unsupported");
		}
	}

	private writeContainer(value: object): void {
		if (this.ancestors.has(value)) throw new JsonEncodingError("cycle");
		if (this.ancestors.size === MAX_CONTAINER_DEPTH) {
			throw new JsonEncodingError("depth");
		}
		if (types.isProxy(value)) throw new JsonEncodingError("unsupported");

		this.ancestors.add(value);
		const record = JsonRecord.entriesOf(value);
		if (record !== undefined) {
			this.writeRecord(record);
		} else if (Array.isArray(value)) {
			this.rejectToJsonHook(value);
			this.writeArray(value);
		} else if (this.allowPlainObjects && this.isPlainObject(value)) {
			this.rejectToJsonHook(value);
			this.writeObject(value);
		} else {
			throw new JsonEncodingError("unsupported");
		}
		this.ancestors.delete(value);
	}

	private isPlainObject(value: object): boolean {
		const prototype: unknown = Object.getPrototypeOf(value);
		return prototype === Object.prototype || prototype === null;
	}

	private rejectToJsonHook(value: object): void {
		const toJson = Object.getOwnPropertyDescriptor(value, "toJSON");
		if (
			toJson &&
			(!("value" in toJson) || typeof toJson.value === "function")
		) {
			throw new JsonEncodingError("unsupported");
		}
	}

	private writeArray(value: readonly unknown[]): void {
		this.requireCapacity(Math.max(2, 2 * value.length + 1));
		this.writeByte(0x5b);
		for (let index = 0; index < value.length; index++) {
			if (index > 0) this.writeByte(0x2c);

			this.writeValue(this.indexedValue(value, index, null));
		}
		this.writeByte(0x5d);
	}

	private writeRecord(entries: readonly JsonEntry[]): void {
		if (types.isProxy(entries) || !Array.isArray(entries)) {
			throw new JsonEncodingError("unsupported");
		}
		this.requireCapacity(Math.max(2, 5 * entries.length + 1));
		const keys = new Set<string>();
		this.writeByte(0x7b);
		for (let index = 0; index < entries.length; index++) {
			const entry = this.indexedValue(entries, index);
			if (types.isProxy(entry) || !Array.isArray(entry) || entry.length !== 2) {
				throw new JsonEncodingError("unsupported");
			}
			const key = this.indexedValue(entry, 0);
			if (typeof key !== "string") throw new JsonEncodingError("unsupported");
			if (index > 0) this.writeByte(0x2c);
			this.writeString(key);
			if (keys.has(key)) throw new JsonEncodingError("duplicate-key");
			keys.add(key);
			this.writeByte(0x3a);
			this.writeValue(this.indexedValue(entry, 1));
		}
		this.writeByte(0x7d);
	}

	private indexedValue(
		array: readonly unknown[],
		index: number,
		missing?: unknown,
	): unknown {
		const property = Object.getOwnPropertyDescriptor(array, index);
		if (property && !("value" in property)) {
			throw new JsonEncodingError("unsupported");
		}
		return property ? property.value : missing;
	}

	private writeObject(value: object): void {
		this.writeByte(0x7b);
		let first = true;
		for (const key in value) {
			const property = Object.getOwnPropertyDescriptor(value, key);
			if (!property?.enumerable) continue;
			if (!("value" in property)) throw new JsonEncodingError("unsupported");

			if (!first) this.writeByte(0x2c);
			first = false;
			this.writeString(key);
			this.writeByte(0x3a);
			this.writeValue(property.value);
		}
		this.writeByte(0x7d);
	}

	private writeString(value: string): void {
		this.requireCapacity(value.length + 2);
		this.writeByte(0x22);
		for (let index = 0; index < value.length; index++) {
			const code = value.charCodeAt(index);
			if (code >= 0xd800 && code <= 0xdbff) {
				const next = value.charCodeAt(index + 1);
				if (next >= 0xdc00 && next <= 0xdfff) {
					this.writeCodePoint(
						0x10000 + ((code - 0xd800) << 10) + next - 0xdc00,
					);
					index++;
					continue;
				}
			}

			const escapedCode = ESCAPES.get(code);
			if (escapedCode !== undefined) {
				this.writeAscii(escapedCode);
			} else if (code < 0x20 || (code >= 0xd800 && code <= 0xdfff)) {
				this.writeAscii(`\\u${code.toString(16).padStart(4, "0")}`);
			} else {
				this.writeCodePoint(code);
			}
		}
		this.writeByte(0x22);
	}

	private writeCodePoint(code: number): void {
		if (code <= 0x7f) {
			this.writeByte(code);
		} else if (code <= 0x7ff) {
			this.writeByte(0xc0 | (code >> 6));
			this.writeByte(0x80 | (code & 0x3f));
		} else if (code <= 0xffff) {
			this.writeByte(0xe0 | (code >> 12));
			this.writeByte(0x80 | ((code >> 6) & 0x3f));
			this.writeByte(0x80 | (code & 0x3f));
		} else {
			this.writeByte(0xf0 | (code >> 18));
			this.writeByte(0x80 | ((code >> 12) & 0x3f));
			this.writeByte(0x80 | ((code >> 6) & 0x3f));
			this.writeByte(0x80 | (code & 0x3f));
		}
	}

	private writeAscii(value: string): void {
		this.requireCapacity(value.length);
		for (let index = 0; index < value.length; index++) {
			this.destination[this.offset++] = value.charCodeAt(index);
		}
	}

	private writeByte(byte: number): void {
		this.requireCapacity(1);
		this.destination[this.offset++] = byte;
	}

	private requireCapacity(bytes: number): void {
		if (bytes > this.destination.byteLength - this.offset) {
			throw new PayloadTooLargeError(this.destination.byteLength);
		}
	}
}
