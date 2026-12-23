import { envelopeFrame } from "./envelope-frame";

export function ofALaterVersion(): Uint8Array {
	const later = envelopeFrame(new TextEncoder().encode('"charge"'));

	later[0] += 1;

	return later;
}
