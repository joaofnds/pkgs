import { FrameTooLargeError } from "./frame-too-large-error";
import { Topic } from "./topic";

export const MAX_PAYLOAD_BYTES = 60 * 1024;
export const MAX_LIVE_FRAME_BYTES = 64 * 1024;
export const MAX_PARKING_FRAME_BYTES = 80 * 1024;

export function validateFrameSize(bytes: Uint8Array, maximum: number): void {
	if (bytes.byteLength > maximum) {
		throw new FrameTooLargeError(bytes.byteLength, maximum);
	}
}

export function validateTopicFrame(topic: Topic, bytes: Uint8Array): void {
	validateFrameSize(
		bytes,
		topic.parking === undefined
			? MAX_LIVE_FRAME_BYTES
			: MAX_PARKING_FRAME_BYTES,
	);
}
