import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PAYLOAD_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	TIMESTAMP_OFFSET,
	VERSION,
} from "./envelope-format";
import { EventId, MAX_EVENT_ID_PART_BYTES } from "./event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidEnvelopeError } from "./invalid-envelope-error";
import { UnsupportedEnvelopeVersionError } from "./unsupported-envelope-version-error";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class Envelope {
	readonly version = VERSION;
	readonly id: EventId;
	readonly dispatchedAt: Date;
	readonly payload: Uint8Array;

	constructor(props: { id: EventId; dispatchedAt: Date; payload: Uint8Array }) {
		this.id = props.id;
		this.dispatchedAt = props.dispatchedAt;
		this.payload = props.payload;
	}

	toBytes(): Uint8Array {
		return Envelope.encode(this, this.payload);
	}

	static encode(
		metadata: { id: EventId; dispatchedAt: Date },
		payload: Uint8Array,
	): Uint8Array {
		validateFrameSize(payload, MAX_PAYLOAD_BYTES);
		const dispatchedAt = metadata.dispatchedAt.getTime();
		Envelope.validateTimestamp(dispatchedAt);
		const producer = encoder.encode(metadata.id.producer);
		const value = encoder.encode(metadata.id.value);
		const headerLength = FIXED_HEADER_BYTES + producer.length + value.length;
		const frame = new Uint8Array(headerLength + payload.byteLength);
		const view = new DataView(frame.buffer);
		view.setUint8(0, VERSION);
		view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
		view.setFloat64(TIMESTAMP_OFFSET, dispatchedAt);
		view.setUint16(PRODUCER_LENGTH_OFFSET, producer.length);
		view.setUint16(ID_LENGTH_OFFSET, value.length);
		view.setUint16(PAYLOAD_LENGTH_OFFSET, payload.byteLength);
		frame.set(producer, FIXED_HEADER_BYTES);
		frame.set(value, FIXED_HEADER_BYTES + producer.length);
		frame.set(payload, headerLength);
		return frame;
	}

	static parse(bytes: Uint8Array): Envelope {
		validateFrameSize(bytes, MAX_LIVE_FRAME_BYTES);
		if (bytes.byteLength === 0) throw new InvalidEnvelopeError("version");

		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const version = view.getUint8(0);
		if (version !== VERSION) throw new UnsupportedEnvelopeVersionError(version);
		if (bytes.byteLength < FIXED_HEADER_BYTES)
			throw new InvalidEnvelopeError("header length");

		const headerLength = view.getUint16(HEADER_LENGTH_OFFSET);
		const time = view.getFloat64(TIMESTAMP_OFFSET);
		Envelope.validateTimestamp(time);
		const producerLength = view.getUint16(PRODUCER_LENGTH_OFFSET);
		const valueLength = view.getUint16(ID_LENGTH_OFFSET);
		const producerEnd = FIXED_HEADER_BYTES + producerLength;
		const identityEnd = producerEnd + valueLength;
		if (
			producerLength === 0 ||
			valueLength === 0 ||
			producerLength > MAX_EVENT_ID_PART_BYTES ||
			valueLength > MAX_EVENT_ID_PART_BYTES ||
			identityEnd > headerLength
		) {
			throw new InvalidEnvelopeError("identity length");
		}
		if (
			headerLength + view.getUint16(PAYLOAD_LENGTH_OFFSET) !==
			bytes.byteLength
		)
			throw new InvalidEnvelopeError("payload length");

		const payload = bytes.subarray(headerLength);
		validateFrameSize(payload, MAX_PAYLOAD_BYTES);
		let id: EventId;
		try {
			id = new EventId({
				producer: decoder.decode(
					bytes.subarray(FIXED_HEADER_BYTES, producerEnd),
				),
				value: decoder.decode(bytes.subarray(producerEnd, identityEnd)),
			});
		} catch (cause) {
			throw new InvalidEnvelopeError("identity", cause);
		}
		return new Envelope({
			id,
			dispatchedAt: new Date(time),
			payload: Uint8Array.from(payload),
		});
	}

	private static validateTimestamp(time: number): void {
		if (!Number.isSafeInteger(time) || Math.abs(time) > 8_640_000_000_000_000) {
			throw new InvalidEnvelopeError("timestamp");
		}
	}
}
