import { Bytes } from "@joaofnds/flume";

export function asBuffer(bytes: Bytes): Buffer {
	return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
