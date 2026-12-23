import { utf8Bytes } from "./utf8-bytes";

export function jsonBytes(value: unknown): Uint8Array {
	return utf8Bytes(JSON.stringify(value));
}
