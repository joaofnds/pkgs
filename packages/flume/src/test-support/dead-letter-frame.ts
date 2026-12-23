export function deadLetterFrame(
	version: number,
	metadata: unknown,
	body: Uint8Array = Uint8Array.of(0xfe),
): Uint8Array {
	const header = new TextEncoder().encode(JSON.stringify(metadata));
	return Uint8Array.of(version, 0, header.length, ...header, ...body);
}
