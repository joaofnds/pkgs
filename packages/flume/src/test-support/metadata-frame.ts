const HEADER_LENGTH_BYTES = 2;

export function metadataFrame(
	version: number,
	metadata: Uint8Array,
	body: Uint8Array,
): Uint8Array {
	const length = new Uint8Array(HEADER_LENGTH_BYTES);

	new DataView(length.buffer).setUint16(0, metadata.length);

	return Uint8Array.of(version, ...length, ...metadata, ...body);
}
