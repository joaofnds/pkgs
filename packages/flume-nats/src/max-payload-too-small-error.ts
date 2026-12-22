import { MAX_PARKING_FRAME_BYTES } from "@joaofnds/flume";

/** What the headers beside a frame can take up, which the server counts with it: a dead letter's message id and stream name under the longest names come to about 510 bytes. */
const HEADER_ALLOWANCE_BYTES = 1024;

/** The least a server's `max_payload` may be to hold every frame flume writes. */
export const MIN_MAX_PAYLOAD_BYTES =
	MAX_PARKING_FRAME_BYTES + HEADER_ALLOWANCE_BYTES;

export class MaxPayloadTooSmallError extends Error {
	readonly required = MIN_MAX_PAYLOAD_BYTES;

	constructor(readonly maxPayload: number) {
		super(
			`the server's max_payload is ${maxPayload} bytes, and flume writes messages of up to ${MIN_MAX_PAYLOAD_BYTES}`,
		);
		this.name = "MaxPayloadTooSmallError";
	}
}
