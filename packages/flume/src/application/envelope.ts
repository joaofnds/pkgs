import { EventId, MAX_EVENT_ID_PART_BYTES } from "../domain/event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	validateFrameSize,
} from "../domain/frame-limits";
import { Bytes } from "../ports/codec";
import {
	FIXED_HEADER_BYTES,
	HEADER_LENGTH_OFFSET,
	ID_LENGTH_OFFSET,
	PAYLOAD_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	TIMESTAMP_OFFSET,
	VERSION,
} from "./envelope-format";
import { InvalidEnvelopeError } from "./invalid-envelope-error";
import { UnsupportedEnvelopeVersionError } from "./unsupported-envelope-version-error";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export class Envelope {
	readonly version = VERSION;
	readonly id: EventId;
	readonly dispatchedAt: Date;
	readonly payload: Bytes;

	constructor(props: { id: EventId; dispatchedAt: Date; payload: Bytes }) {
		this.id = props.id;
		this.dispatchedAt = props.dispatchedAt;
		this.payload = props.payload;
	}

	toBytes(): Bytes {
		validateFrameSize(this.payload, MAX_PAYLOAD_BYTES);
		return Envelope.encode(this, this.payload.length, (destination) => {
			destination.set(this.payload);
			return this.payload.byteLength;
		});
	}

	static encode(
		metadata: { id: EventId; dispatchedAt: Date },
		capacity: number,
		writePayload: (destination: Bytes) => number,
	): Bytes {
		const dispatchedAt = metadata.dispatchedAt.getTime();
		Envelope.validateTimestamp(dispatchedAt);
		if (!(metadata.id instanceof EventId)) {
			throw new InvalidEnvelopeError("identity");
		}
		if (
			!Number.isSafeInteger(capacity) ||
			capacity < 0 ||
			capacity > MAX_PAYLOAD_BYTES
		) {
			throw new InvalidEnvelopeError("payload capacity");
		}
		const producer = encoder.encode(metadata.id.producer);
		const value = encoder.encode(metadata.id.value);
		const headerLength = FIXED_HEADER_BYTES + producer.length + value.length;
		const frame = new Uint8Array(headerLength + capacity);
		const view = new DataView(frame.buffer);
		view.setUint8(0, VERSION);
		view.setUint16(HEADER_LENGTH_OFFSET, headerLength);
		view.setFloat64(TIMESTAMP_OFFSET, dispatchedAt);
		view.setUint16(PRODUCER_LENGTH_OFFSET, producer.length);
		view.setUint16(ID_LENGTH_OFFSET, value.length);
		frame.set(producer, FIXED_HEADER_BYTES);
		frame.set(value, FIXED_HEADER_BYTES + producer.length);
		const written = writePayload(frame.subarray(headerLength));
		if (!Number.isSafeInteger(written) || written < 0 || written > capacity) {
			throw new InvalidEnvelopeError("payload length");
		}
		view.setUint16(PAYLOAD_LENGTH_OFFSET, written);
		return frame.subarray(0, headerLength + written);
	}

	static parse(bytes: Bytes): Envelope {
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
