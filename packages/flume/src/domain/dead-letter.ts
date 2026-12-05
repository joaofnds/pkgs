import { validateDeliveryMode } from "./delivery-mode";
import { Envelope } from "./envelope";
import { EventId } from "./event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidDeadLetterError } from "./invalid-dead-letter-error";
import { ParkingAddress } from "./parking-address";
import { Topic } from "./topic";
import { TruncatedDeadLetterError } from "./truncated-dead-letter-error";

const VERSION = 4;
const HEADER_BYTES = 3;
export const MAX_METADATA_BYTES =
	MAX_PARKING_FRAME_BYTES - MAX_LIVE_FRAME_BYTES - HEADER_BYTES;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const READABLE_CAUSES = [
	"exhausted",
	"delivery-limit",
	"permanent-failure",
	"retention-deadline",
] as const;
const UNREADABLE_CAUSES = [
	"invalid-envelope",
	"unsupported-envelope-version",
] as const;
const QUARANTINE_FORMATS = ["native-body", "redis-fields"] as const;

export interface QuarantineProvenance {
	readonly position: string;
	readonly format: (typeof QUARANTINE_FORMATS)[number];
}
export interface ReadableSource {
	readonly cause: (typeof READABLE_CAUSES)[number];
}
export interface UnreadableSource {
	readonly cause: (typeof UNREADABLE_CAUSES)[number];
	readonly brokerId: string;
	readonly provenance?: QuarantineProvenance;
}
export type ParkingSource = ReadableSource | UnreadableSource;
export type ParkingCause = ParkingSource["cause"];
export interface ParkingDetails {
	readonly source: ParkingSource;
	readonly destination: ParkingAddress;
	readonly deliveryCount: number;
	readonly parkedAt: Date;
}

function isOneOf<T extends string>(
	values: readonly T[],
	value: unknown,
): value is T {
	return values.some((candidate) => candidate === value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readable(source: ParkingSource): source is ReadableSource {
	return isOneOf(READABLE_CAUSES, source.cause);
}

function validText(value: unknown): boolean {
	return typeof value === "string" && value.length > 0 && value.isWellFormed();
}

function validateSource(source: unknown): asserts source is ParkingSource {
	if (!isRecord(source)) throw new InvalidDeadLetterError("source");
	if (isOneOf(READABLE_CAUSES, source.cause)) return;
	if (!isOneOf(UNREADABLE_CAUSES, source.cause))
		throw new InvalidDeadLetterError("source");
	if (!validText(source.brokerId))
		throw new InvalidDeadLetterError("broker id");
	const provenance = source.provenance;
	if (
		provenance !== undefined &&
		(!isRecord(provenance) ||
			!validText(provenance.position) ||
			!isOneOf(QUARANTINE_FORMATS, provenance.format))
	)
		throw new InvalidDeadLetterError("quarantine provenance");
}

function validateDetails(details: ParkingDetails): void {
	validateSource(details.source);
	if (!(details.destination instanceof ParkingAddress))
		throw new InvalidDeadLetterError("destination");
	if (!Number.isSafeInteger(details.deliveryCount) || details.deliveryCount < 1)
		throw new InvalidDeadLetterError("delivery count");
	if (
		!(details.parkedAt instanceof Date) ||
		Number.isNaN(details.parkedAt.getTime())
	)
		throw new InvalidDeadLetterError("parked at");
}

function envelopeIn(body: Uint8Array): Envelope {
	try {
		return Envelope.parse(body);
	} catch (cause) {
		throw new InvalidDeadLetterError("body", cause);
	}
}

function writeMetadata(details: ParkingDetails): Record<string, unknown> {
	const { source, destination, deliveryCount, parkedAt } = details;
	return {
		cause: source.cause,
		...(readable(source)
			? {}
			: {
					brokerId: source.brokerId,
					...(source.provenance && { provenance: source.provenance }),
				}),
		destination: {
			topic: destination.topic.name,
			namespace: destination.namespace,
			subscription: destination.subscription,
			delivery: destination.delivery,
			...(destination.instanceId !== undefined && {
				instanceId: destination.instanceId,
			}),
		},
		deliveryCount,
		parkedAt: parkedAt.getTime(),
	};
}

function readSource(metadata: Record<string, unknown>): ParkingSource {
	const { cause, brokerId, provenance } = metadata;
	if (isOneOf(READABLE_CAUSES, cause)) {
		if (brokerId !== undefined || provenance !== undefined)
			throw new InvalidDeadLetterError("source");
		return { cause };
	}
	if (!isOneOf(UNREADABLE_CAUSES, cause))
		throw new InvalidDeadLetterError("source");
	if (typeof brokerId !== "string")
		throw new InvalidDeadLetterError("metadata");
	if (provenance === undefined) return { cause, brokerId };
	if (
		!isRecord(provenance) ||
		typeof provenance.position !== "string" ||
		!isOneOf(QUARANTINE_FORMATS, provenance.format)
	)
		throw new InvalidDeadLetterError("quarantine provenance");
	return {
		cause,
		brokerId,
		provenance: { position: provenance.position, format: provenance.format },
	};
}

function readDestination(destination: unknown): ParkingAddress {
	if (!isRecord(destination)) throw new InvalidDeadLetterError("destination");
	const { topic, namespace, subscription, delivery, instanceId } = destination;
	if (
		typeof topic !== "string" ||
		typeof namespace !== "string" ||
		typeof subscription !== "string" ||
		(instanceId !== undefined && typeof instanceId !== "string")
	)
		throw new InvalidDeadLetterError("destination");
	try {
		validateDeliveryMode(delivery, "destination.delivery");
		return new ParkingAddress({
			topic: new Topic(topic),
			namespace,
			subscription,
			delivery,
			instanceId,
		});
	} catch (cause) {
		throw new InvalidDeadLetterError("destination", cause);
	}
}

function readMetadata(metadata: unknown): ParkingDetails {
	if (!isRecord(metadata)) throw new InvalidDeadLetterError("metadata");
	const { deliveryCount, parkedAt } = metadata;
	if (
		typeof deliveryCount !== "number" ||
		typeof parkedAt !== "number" ||
		!Number.isInteger(parkedAt)
	)
		throw new InvalidDeadLetterError("metadata");

	return {
		source: readSource(metadata),
		destination: readDestination(metadata.destination),
		deliveryCount,
		parkedAt: new Date(parkedAt),
	};
}

function encode(body: Uint8Array, details: ParkingDetails): Uint8Array {
	const header = encoder.encode(JSON.stringify(writeMetadata(details)));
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
	readonly eventId?: EventId;
	private readonly frame: Uint8Array;
	constructor(props: { body: Uint8Array; details: ParkingDetails }) {
		validateDetails(props.details);
		if (readable(props.details.source))
			this.eventId = envelopeIn(props.body).id;
		this.frame = encode(props.body, props.details);
		this.body = props.body;
		this.details = props.details;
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
