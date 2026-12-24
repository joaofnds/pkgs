import { metadataFrame } from "./metadata-frame";

export function deadLetterFrame(
	version: number,
	metadata: unknown,
	body: Uint8Array = Uint8Array.of(0xfe),
): Uint8Array {
	return metadataFrame({
		version,
		metadata: new TextEncoder().encode(JSON.stringify(metadata)),
		body,
	});
}
