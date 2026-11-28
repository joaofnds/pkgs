import { crc32 } from "node:zlib";
import { EventId, MAX_EVENT_ID_PART_BYTES } from "../domain/event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PAYLOAD_BYTES,
	validateFrameSize,
} from "../domain/frame-limits";
import { Bytes } from "../ports/codec";
import {
	CHECKSUM_OFFSET,
	HEADER_BYTES,
	ID_LENGTH_OFFSET,
	PAYLOAD_LENGTH_OFFSET,
	PRODUCER_LENGTH_OFFSET,
	TIMESTAMP_OFFSET,
	VERSION,
} from "./envelope-format";
import { InvalidEnvelopeError } from "./invalid-envelope-error";
import { TruncatedEnvelopeError } from "./truncated-envelope-error";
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
		const payloadStart = HEADER_BYTES + producer.length + value.length;
		const frame = new Uint8Array(payloadStart + capacity);
		const view = new DataView(frame.buffer);
		view.setUint8(0, VERSION);
		view.setFloat64(TIMESTAMP_OFFSET, dispatchedAt);
		view.setUint16(PRODUCER_LENGTH_OFFSET, producer.length);
		view.setUint16(ID_LENGTH_OFFSET, value.length);
		frame.set(producer, HEADER_BYTES);
		frame.set(value, HEADER_BYTES + producer.length);
		const written = writePayload(frame.subarray(payloadStart));
		if (!Number.isSafeInteger(written) || written < 0 || written > capacity) {
			throw new InvalidEnvelopeError("payload length");
		}
		view.setUint16(PAYLOAD_LENGTH_OFFSET, written);
		const bytes = frame.subarray(0, payloadStart + written);
		view.setUint32(CHECKSUM_OFFSET, checksum(bytes));
		return bytes;
	}

	static parse(bytes: Bytes): Envelope {
		validateFrameSize(bytes, MAX_LIVE_FRAME_BYTES);
		if (bytes.length < HEADER_BYTES) {
			throw new TruncatedEnvelopeError(bytes.length);
		}
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const version = view.getUint8(0);
		if (version !== VERSION) {
			throw new UnsupportedEnvelopeVersionError(version);
		}
		const time = view.getFloat64(TIMESTAMP_OFFSET);
		Envelope.validateTimestamp(time);
		const producerLength = view.getUint16(PRODUCER_LENGTH_OFFSET);
		const valueLength = view.getUint16(ID_LENGTH_OFFSET);
		const producerEnd = HEADER_BYTES + producerLength;
		const payloadStart = producerEnd + valueLength;
		if (
			producerLength === 0 ||
			valueLength === 0 ||
			producerLength > MAX_EVENT_ID_PART_BYTES ||
			valueLength > MAX_EVENT_ID_PART_BYTES ||
			payloadStart > bytes.byteLength
		) {
			throw new InvalidEnvelopeError("identity length");
		}
		const payload = bytes.subarray(payloadStart);
		validateFrameSize(payload, MAX_PAYLOAD_BYTES);
		if (view.getUint16(PAYLOAD_LENGTH_OFFSET) !== payload.byteLength) {
			throw new InvalidEnvelopeError("payload length");
		}
		if (view.getUint32(CHECKSUM_OFFSET) !== checksum(bytes)) {
			throw new InvalidEnvelopeError("checksum");
		}
		let id: EventId;
		try {
			id = new EventId({
				producer: decoder.decode(bytes.subarray(HEADER_BYTES, producerEnd)),
				value: decoder.decode(bytes.subarray(producerEnd, payloadStart)),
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

function checksum(frame: Bytes): number {
	const header = crc32(frame.subarray(0, CHECKSUM_OFFSET));
	return crc32(frame.subarray(HEADER_BYTES), header);
}
