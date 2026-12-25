import { envelopeFrame } from "./envelope-frame";
import { payloadNotUtf8 } from "./payload-not-utf8";

export function withPayloadNotUtf8(): Uint8Array {
	return envelopeFrame(payloadNotUtf8());
}
