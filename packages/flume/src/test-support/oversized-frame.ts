import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PAYLOAD_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	VERSION,
} from "../domain/envelope-format";
import { MAX_LIVE_FRAME_BYTES } from "../domain/frame-limits";

export function oversizedFrame(): Uint8Array {
	const identity = new TextEncoder().encode("pe");
	const headerLength = FIXED_HEADER_BYTES + identity.length;
	const payloadLength = MAX_LIVE_FRAME_BYTES - headerLength + 1;
	const frame = new Uint8Array(headerLength + payloadLength);
	const view = new DataView(frame.buffer);

	view.setUint8(0, VERSION);
	view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
	view.setUint16(PRODUCER_LENGTH_OFFSET, 1);
	view.setUint16(ID_LENGTH_OFFSET, 1);
	view.setUint16(PAYLOAD_LENGTH_OFFSET, payloadLength);
	frame.set(identity, FIXED_HEADER_BYTES);

	return frame;
}
