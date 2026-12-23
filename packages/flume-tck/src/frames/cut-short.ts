import { envelopeFrame } from "./envelope-frame";

export function cutShort(): Uint8Array {
	const whole = envelopeFrame(new TextEncoder().encode('"charge"'));
	return whole.slice(0, whole.byteLength - 1);
}
