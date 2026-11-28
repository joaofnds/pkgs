import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidDeadLetterError } from "./invalid-dead-letter-error";
import { TruncatedDeadLetterError } from "./truncated-dead-letter-error";

const VERSION = 2;
const HEADER_BYTES = 3;
const MAX_METADATA_BYTES =
	MAX_PARKING_FRAME_BYTES - MAX_LIVE_FRAME_BYTES - HEADER_BYTES;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export type ParkingSource =
	| { readonly cause: "attempts-exhausted"; readonly eventId: string }
	| { readonly cause: "invalid-envelope"; readonly brokerId: string };

export interface ParkingDetails {
	readonly source: ParkingSource;
	readonly destination: string;
	readonly deliveryCount: number;
	readonly parkedAt: Date;
}

export class DeadLetter {
	readonly body: Uint8Array;
	readonly details: ParkingDetails;

	constructor(props: { body: Uint8Array; details: ParkingDetails }) {
		this.body = props.body;
		this.details = props.details;
	}

	get originalId(): string | undefined {
		const source = this.details.source;
		return source.cause === "attempts-exhausted" ? source.eventId : undefined;
	}

	toBytes(): Uint8Array {
		validateFrameSize(this.body, MAX_LIVE_FRAME_BYTES);
		const { source, destination, deliveryCount, parkedAt } = this.details;
		const id =
			source.cause === "attempts-exhausted" ? source.eventId : source.brokerId;
		const timestamp = parkedAt.getTime();
		validateMetadata(source.cause, id, destination, deliveryCount, timestamp);
		const metadata = encoder.encode(
			JSON.stringify([source.cause, id, destination, deliveryCount, timestamp]),
		);
		validateFrameSize(metadata, MAX_METADATA_BYTES);
		const frame = new Uint8Array(
			HEADER_BYTES + metadata.length + this.body.length,
		);
		const view = new DataView(frame.buffer);
		view.setUint8(0, VERSION);
		view.setUint16(1, metadata.length);
		frame.set(metadata, HEADER_BYTES);
		frame.set(this.body, HEADER_BYTES + metadata.length);
		return frame;
	}

	static parse(bytes: Uint8Array): DeadLetter {
		validateFrameSize(bytes, MAX_PARKING_FRAME_BYTES);
		if (bytes.length < HEADER_BYTES)
			throw new TruncatedDeadLetterError(bytes.length);
		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		if (view.getUint8(0) !== VERSION)
			throw new InvalidDeadLetterError("version");
		const metadataLength = view.getUint16(1);
		const metadataEnd = HEADER_BYTES + metadataLength;
		if (bytes.length < metadataEnd)
			throw new TruncatedDeadLetterError(bytes.length);
		if (metadataLength === 0 || metadataLength > MAX_METADATA_BYTES) {
			throw new InvalidDeadLetterError("metadata length");
		}

		const body = bytes.subarray(metadataEnd);
		validateFrameSize(body, MAX_LIVE_FRAME_BYTES);
		let metadata: unknown;
		try {
			metadata = JSON.parse(
				decoder.decode(bytes.subarray(HEADER_BYTES, metadataEnd)),
			);
		} catch (cause) {
			throw new InvalidDeadLetterError("metadata", cause);
		}
		if (!Array.isArray(metadata) || metadata.length !== 5) {
			throw new InvalidDeadLetterError("metadata");
		}
		const [cause, id, destination, deliveryCount, timestamp]: unknown[] =
			metadata;
		if (
			(cause !== "attempts-exhausted" && cause !== "invalid-envelope") ||
			typeof id !== "string" ||
			typeof destination !== "string" ||
			typeof deliveryCount !== "number" ||
			typeof timestamp !== "number"
		) {
			throw new InvalidDeadLetterError("metadata");
		}
		validateMetadata(cause, id, destination, deliveryCount, timestamp);
		return new DeadLetter({
			body: Uint8Array.from(body),
			details: {
				source:
					cause === "attempts-exhausted"
						? { cause, eventId: id }
						: { cause, brokerId: id },
				destination,
				deliveryCount,
				parkedAt: new Date(timestamp),
			},
		});
	}
}

function validateMetadata(
	cause: string,
	id: string,
	destination: string,
	count: number,
	timestamp: number,
): void {
	if (
		(cause !== "attempts-exhausted" && cause !== "invalid-envelope") ||
		id.length === 0 ||
		id.length > 3_100 ||
		!id.isWellFormed() ||
		destination.length === 0 ||
		destination.length > 4_000 ||
		!destination.isWellFormed() ||
		!Number.isSafeInteger(count) ||
		count < 1 ||
		!Number.isSafeInteger(timestamp) ||
		Math.abs(timestamp) > 8_640_000_000_000_000
	) {
		throw new InvalidDeadLetterError("metadata");
	}
}
