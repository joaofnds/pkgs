import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";
import { JsonCodec } from "../index";

export function encodedBy(codec: JsonCodec, value: unknown): Uint8Array {
	const destination = new Uint8Array(MAX_PAYLOAD_BYTES);
	return destination.slice(0, codec.encodeInto(value, destination));
}
