import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidDeadLetterError } from "./invalid-dead-letter-error";
import { TruncatedDeadLetterError } from "./truncated-dead-letter-error";

const VERSION = 3;
const HEADER_BYTES = 3;
export const MAX_METADATA_BYTES =
	MAX_PARKING_FRAME_BYTES - MAX_LIVE_FRAME_BYTES - HEADER_BYTES;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface QuarantineProvenance {
	readonly position: string;
	readonly format: "native-body" | "redis-fields";
}
export interface ReadableSource {
	readonly cause: "attempts-exhausted" | "permanent-failure";
	readonly eventId: string;
}
export interface UnreadableSource {
	readonly cause: "invalid-envelope" | "unsupported-envelope-version";
	readonly brokerId: string;
	readonly provenance?: QuarantineProvenance;
}
export type ParkingSource = ReadableSource | UnreadableSource;
export interface ParkingDetails {
	readonly source: ParkingSource;
	readonly destination: string;
	readonly deliveryCount: number;
	readonly parkedAt: Date;
	readonly handlerInvoked?: boolean;
}

function readable(source: ParkingSource): source is ReadableSource {
	return (
		source.cause === "attempts-exhausted" ||
		source.cause === "permanent-failure"
	);
}

function validText(value: string): boolean {
	return value.length > 0 && value.isWellFormed();
}

function validateDetails(details: ParkingDetails): void {
	const { source, destination, deliveryCount, parkedAt, handlerInvoked } =
		details;
	if (readable(source)) {
		if (!validText(source.eventId))
			throw new InvalidDeadLetterError("event id");
	} else {
		if (!validText(source.brokerId))
			throw new InvalidDeadLetterError("broker id");
		if (source.provenance && !validText(source.provenance.position))
			throw new InvalidDeadLetterError("quarantine provenance");
	}
	if (!validText(destination)) throw new InvalidDeadLetterError("destination");
	if (!Number.isSafeInteger(deliveryCount) || deliveryCount < 1)
		throw new InvalidDeadLetterError("delivery count");
	if (Number.isNaN(parkedAt.getTime()))
		throw new InvalidDeadLetterError("parked at");
	if (
		(source.cause === "permanent-failure" && handlerInvoked !== true) ||
		(source.cause !== "permanent-failure" && handlerInvoked === true)
	)
		throw new InvalidDeadLetterError("handler invocation");
}

function readSource(cause: unknown, id: string, raw: unknown): ParkingSource {
	if (
		cause === "invalid-envelope" ||
		cause === "unsupported-envelope-version"
	) {
		if (raw === undefined) return { cause, brokerId: id };
		if (
			!Array.isArray(raw) ||
			raw.length !== 2 ||
			typeof raw[0] !== "string" ||
			(raw[1] !== "native-body" && raw[1] !== "redis-fields")
		)
			throw new InvalidDeadLetterError("quarantine provenance");
		return {
			cause,
			brokerId: id,
			provenance: { position: raw[0], format: raw[1] },
		};
	}
	if (
		(cause === "permanent-failure" || cause === "attempts-exhausted") &&
		raw === undefined
	)
		return { cause, eventId: id };
	throw new InvalidDeadLetterError("source");
}

function readMetadata(metadata: unknown): ParkingDetails {
	if (!Array.isArray(metadata) || metadata.length < 5 || metadata.length > 7)
		throw new InvalidDeadLetterError("metadata");
	const [
		cause,
		id,
		destination,
		deliveryCount,
		timestamp,
		handlerInvoked,
		raw,
	]: unknown[] = metadata;
	if (
		typeof id !== "string" ||
		typeof destination !== "string" ||
		typeof deliveryCount !== "number" ||
		typeof timestamp !== "number" ||
		!Number.isInteger(timestamp) ||
		(handlerInvoked !== undefined && typeof handlerInvoked !== "boolean")
	)
		throw new InvalidDeadLetterError("metadata");

	return {
		source: readSource(cause, id, raw),
		destination,
		deliveryCount,
		parkedAt: new Date(timestamp),
		...(handlerInvoked === undefined ? {} : { handlerInvoked }),
	};
}

function encode(body: Uint8Array, details: ParkingDetails): Uint8Array {
	const { source, destination, deliveryCount, parkedAt, handlerInvoked } =
		details;
	const provenance = readable(source) ? undefined : source.provenance;
	if (readable(source)) validateFrameSize(body, MAX_LIVE_FRAME_BYTES);
	const metadata: unknown[] = [
		source.cause,
		readable(source) ? source.eventId : source.brokerId,
		destination,
		deliveryCount,
		parkedAt.getTime(),
	];
	if (provenance || handlerInvoked !== undefined)
		metadata.push(handlerInvoked ?? false);
	if (provenance) metadata.push([provenance.position, provenance.format]);
	const header = encoder.encode(JSON.stringify(metadata));
	validateFrameSize(header, MAX_METADATA_BYTES);
	validateFrameSize(
		body,
		MAX_PARKING_FRAME_BYTES - header.length - HEADER_BYTES,
	);

	const frame = new Uint8Array(HEADER_BYTES + header.length + body.length);
	const view = new DataView(frame.buffer);
	view.setUint8(0, VERSION);
	view.setUint16(1, header.length);
	frame.set(header, HEADER_BYTES);
	frame.set(body, HEADER_BYTES + header.length);
	return frame;
}

export class DeadLetter {
	readonly body: Uint8Array;
	readonly details: ParkingDetails;
	private readonly frame: Uint8Array;
	constructor(props: { body: Uint8Array; details: ParkingDetails }) {
		validateDetails(props.details);
		this.frame = encode(props.body, props.details);
		this.body = props.body;
		this.details = props.details;
	}
	get originalId(): string | undefined {
		const source = this.details.source;
		return readable(source) ? source.eventId : undefined;
	}
	toBytes(): Uint8Array {
		return this.frame;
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
		if (metadataLength === 0 || metadataLength > MAX_METADATA_BYTES)
			throw new InvalidDeadLetterError("metadata length");

		let metadata: unknown;
		try {
			metadata = JSON.parse(
				decoder.decode(bytes.subarray(HEADER_BYTES, metadataEnd)),
			);
		} catch (cause) {
			throw new InvalidDeadLetterError("metadata", cause);
		}
		return new DeadLetter({
			body: bytes.slice(metadataEnd),
			details: readMetadata(metadata),
		});
	}
}
