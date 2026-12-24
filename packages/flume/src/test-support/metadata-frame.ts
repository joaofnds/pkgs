const HEADER_LENGTH_BYTES = 2;

export function metadataFrame({
	version,
	metadata,
	body,
}: {
	readonly version: number;
	readonly metadata: Uint8Array;
	readonly body: Uint8Array;
}): Uint8Array {
	const length = new Uint8Array(HEADER_LENGTH_BYTES);

	new DataView(length.buffer).setUint16(0, metadata.length);

	return Uint8Array.of(version, ...length, ...metadata, ...body);
}
