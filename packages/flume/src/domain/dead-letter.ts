import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidDeadLetterError } from "./invalid-dead-letter-error";
import { TruncatedDeadLetterError } from "./truncated-dead-letter-error";

const VERSION = 3;
const HEADER_BYTES = 3;
const MAX_METADATA_BYTES =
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

function validText(value: unknown, max: number): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value.length <= max &&
		value.isWellFormed()
	);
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
		!validText(id, 3100) ||
		!validText(destination, 4000) ||
		typeof deliveryCount !== "number" ||
		!Number.isSafeInteger(deliveryCount) ||
		deliveryCount < 1 ||
		typeof timestamp !== "number" ||
		!Number.isSafeInteger(timestamp) ||
		Math.abs(timestamp) > 8_640_000_000_000_000 ||
		(handlerInvoked !== undefined && typeof handlerInvoked !== "boolean")
	)
		throw new InvalidDeadLetterError("metadata");
	let source: ParkingSource;
	if (
		cause === "invalid-envelope" ||
		cause === "unsupported-envelope-version"
	) {
		let provenance: QuarantineProvenance | undefined;
		if (raw !== undefined) {
			if (
				!Array.isArray(raw) ||
				raw.length !== 2 ||
				!validText(raw[0], 3100) ||
				(raw[1] !== "native-body" && raw[1] !== "redis-fields")
			)
				throw new InvalidDeadLetterError("quarantine provenance");
			provenance = { position: raw[0], format: raw[1] };
		}
		source = { cause, brokerId: id, ...(provenance && { provenance }) };
	} else if (
		(cause === "permanent-failure" || cause === "attempts-exhausted") &&
		raw === undefined
	) {
		source = { cause, eventId: id };
	} else throw new InvalidDeadLetterError("source");
	validateInvocation(cause, handlerInvoked);

	return {
		source,
		destination,
		deliveryCount,
		parkedAt: new Date(timestamp),
		...(handlerInvoked === undefined ? {} : { handlerInvoked }),
	};
}

function validateInvocation(
	cause: ParkingSource["cause"],
	handlerInvoked: unknown,
) {
	if (
		(handlerInvoked !== undefined && typeof handlerInvoked !== "boolean") ||
		(cause === "permanent-failure" && handlerInvoked !== true) ||
		(cause !== "permanent-failure" && handlerInvoked === true)
	)
		throw new InvalidDeadLetterError("handler invocation");
}

export class DeadLetter {
	readonly body: Uint8Array;
	readonly details: ParkingDetails;
	constructor(props: { body: Uint8Array; details: ParkingDetails }) {
		validateInvocation(
			props.details.source.cause,
			props.details.handlerInvoked,
		);
		this.body = props.body;
		this.details = props.details;
	}
	get originalId(): string | undefined {
		const source = this.details.source;
		return readable(source) ? source.eventId : undefined;
	}
	toBytes(): Uint8Array {
		const { source, destination, deliveryCount, parkedAt, handlerInvoked } =
			this.details;
		const provenance = readable(source) ? undefined : source.provenance;
		validateFrameSize(
			this.body,
			provenance
				? MAX_PARKING_FRAME_BYTES - HEADER_BYTES
				: MAX_LIVE_FRAME_BYTES,
		);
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
		readMetadata(metadata);
		const header = encoder.encode(JSON.stringify(metadata));
		validateFrameSize(header, MAX_METADATA_BYTES);
		validateFrameSize(
			this.body,
			MAX_PARKING_FRAME_BYTES - header.length - HEADER_BYTES,
		);
		const frame = new Uint8Array(
			HEADER_BYTES + header.length + this.body.length,
		);
		const view = new DataView(frame.buffer);
		view.setUint8(0, VERSION);
		view.setUint16(1, header.length);
		frame.set(header, HEADER_BYTES);
		frame.set(this.body, HEADER_BYTES + header.length);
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
		const details = readMetadata(metadata);
		const body = bytes.subarray(metadataEnd);
		if (readable(details.source) || !details.source.provenance)
			validateFrameSize(body, MAX_LIVE_FRAME_BYTES);
		return new DeadLetter({ body: Uint8Array.from(body), details });
	}
}
