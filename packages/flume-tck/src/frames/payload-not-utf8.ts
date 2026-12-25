export function payloadNotUtf8(): Uint8Array {
	return Uint8Array.of(0xff, 0xfe, 0xfd);
}
