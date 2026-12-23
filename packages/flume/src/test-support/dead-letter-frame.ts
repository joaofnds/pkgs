const HEADER_LENGTH_BYTES = 2;

export function deadLetterFrame(
	version: number,
	metadata: unknown,
	body: Uint8Array = Uint8Array.of(0xfe),
): Uint8Array {
	const header = new TextEncoder().encode(JSON.stringify(metadata));
	const length = new Uint8Array(HEADER_LENGTH_BYTES);

	new DataView(length.buffer).setUint16(0, header.length);

	return Uint8Array.of(version, ...length, ...header, ...body);
}
