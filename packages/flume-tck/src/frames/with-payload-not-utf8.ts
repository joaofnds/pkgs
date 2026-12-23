import { envelopeFrame } from "./envelope-frame";

export function withPayloadNotUtf8(): Uint8Array {
	return envelopeFrame(Uint8Array.of(0xff, 0xfe, 0xfd));
}
