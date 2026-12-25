import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PAYLOAD_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	TIMESTAMP_OFFSET,
	VERSION,
} from "./envelope-format";
import { EventId } from "./event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidEnvelopeError } from "./invalid-envelope-error";
import { UnsupportedEnvelopeVersionError } from "./unsupported-envelope-version-error";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export class Envelope {
	readonly id: EventId;
	readonly dispatchedAt: Date;
	readonly payload: Uint8Array;

	constructor(props: {
		readonly id: EventId;
		readonly dispatchedAt: Date;
		readonly payload: Uint8Array;
	}) {
		if (Number.isNaN(props.dispatchedAt.getTime())) {
			throw new InvalidEnvelopeError("timestamp");
		}

		validateFrameSize(props.payload, MAX_PAYLOAD_BYTES);

		this.id = props.id;
		this.dispatchedAt = props.dispatchedAt;
		this.payload = props.payload;
	}

	toBytes(): Uint8Array {
		const { payload } = this;
		const { producer, value } = this.id;
		const headerLength = FIXED_HEADER_BYTES + producer.length + value.length;
		const frame = new Uint8Array(headerLength + payload.byteLength);
		const view = new DataView(frame.buffer);

		view.setUint8(0, VERSION);
		view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
		view.setFloat64(TIMESTAMP_OFFSET, this.dispatchedAt.getTime());
		view.setUint16(PRODUCER_LENGTH_OFFSET, producer.length);
		view.setUint16(ID_LENGTH_OFFSET, value.length);
		view.setUint16(PAYLOAD_LENGTH_OFFSET, payload.byteLength);
		encoder.encodeInto(
			producer + value,
			frame.subarray(FIXED_HEADER_BYTES, headerLength),
		);
		frame.set(payload, headerLength);

		return frame;
	}

	static parse(bytes: Uint8Array): Envelope {
		validateFrameSize(bytes, MAX_LIVE_FRAME_BYTES);

		if (bytes.byteLength === 0) throw new InvalidEnvelopeError("version");

		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const version = view.getUint8(0);
		if (version !== VERSION) throw new UnsupportedEnvelopeVersionError(version);

		if (bytes.byteLength < FIXED_HEADER_BYTES) {
			throw new InvalidEnvelopeError("header length");
		}

		const headerLength = view.getUint16(HEADER_LENGTH_OFFSET);
		const time = view.getFloat64(TIMESTAMP_OFFSET);
		if (!Number.isInteger(time)) throw new InvalidEnvelopeError("timestamp");

		const producerLength = view.getUint16(PRODUCER_LENGTH_OFFSET);
		const valueLength = view.getUint16(ID_LENGTH_OFFSET);
		const producerEnd = FIXED_HEADER_BYTES + producerLength;
		const identityEnd = producerEnd + valueLength;
		if (identityEnd > headerLength) {
			throw new InvalidEnvelopeError("identity length");
		}

		if (
			headerLength + view.getUint16(PAYLOAD_LENGTH_OFFSET) !==
			bytes.byteLength
		) {
			throw new InvalidEnvelopeError("payload length");
		}

		return new Envelope({
			id: identity({
				producer: bytes.subarray(FIXED_HEADER_BYTES, producerEnd),
				value: bytes.subarray(producerEnd, identityEnd),
			}),
			dispatchedAt: new Date(time),
			payload: new Uint8Array(bytes.subarray(headerLength)),
		});
	}
}

function identity(encoded: {
	readonly producer: Uint8Array;
	readonly value: Uint8Array;
}): EventId {
	try {
		return new EventId({
			producer: decoder.decode(encoded.producer),
			value: decoder.decode(encoded.value),
		});
	} catch (cause) {
		throw new InvalidEnvelopeError("identity", cause);
	}
}
