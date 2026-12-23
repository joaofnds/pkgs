import { MAX_PAYLOAD_BYTES } from "../domain/frame-limits";

export function oversizedPayload(): Uint8Array {
	return new Uint8Array(MAX_PAYLOAD_BYTES + 1);
}
