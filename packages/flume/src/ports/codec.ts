export type Bytes = Uint8Array;

export interface Codec {
	/**
	 * Write to the destination and return the number of bytes written. Throw if
	 * the payload does not fit. The destination may be partially written on error.
	 * Dispatch trusts implementations to bound their traversal and scratch space
	 * by destination size, write only within the destination view, and release it
	 * when the call returns. Omit this method for a decode-only codec used with
	 * already encoded payloads.
	 */
	encodeInto?(value: unknown, destination: Bytes): number;
	decode(body: Bytes): unknown;
}
