import { isDeliveryCount } from "./delivery-count";
import { Envelope } from "./envelope";
import { EventId } from "./event-id";
import {
	MAX_LIVE_FRAME_BYTES,
	MAX_PARKING_FRAME_BYTES,
	validateFrameSize,
} from "./frame-limits";
import { InvalidDeadLetterError } from "./invalid-dead-letter-error";
import { isRecord } from "./is-record";
import { SubscriptionAddress } from "./subscription-address";
import { Topic } from "./topic";
import { TruncatedDeadLetterError } from "./truncated-dead-letter-error";
import { UnsupportedDeadLetterVersionError } from "./unsupported-dead-letter-version-error";

const VERSION = 4;
const METADATA_LENGTH_OFFSET = 1;
const HEADER_BYTES = 3;
const MAX_METADATA_BYTES =
	MAX_PARKING_FRAME_BYTES - MAX_LIVE_FRAME_BYTES - HEADER_BYTES;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const READABLE_CAUSES = [
	"exhausted",
	"delivery-limit",
	"permanent-failure",
	"codec-failure",
	"retention-deadline",
] as const;

const UNREADABLE_CAUSES = [
	"invalid-envelope",
	"unsupported-envelope-version",
] as const;

export interface ReadableSource {
	readonly cause: (typeof READABLE_CAUSES)[number];
}

export interface UnreadableSource {
	readonly cause: (typeof UNREADABLE_CAUSES)[number];
	readonly messageId: string;
	readonly size: number;
}

export type ParkingSource = ReadableSource | UnreadableSource;
export type ParkingCause = ParkingSource["cause"];

export interface ParkingDetails {
	readonly source: ParkingSource;
	readonly destination: SubscriptionAddress;
	readonly deliveryCount: number;
	readonly parkedAt: Date;
}

function isOneOf<T extends string>(
	values: readonly T[],
	value: unknown,
): value is T {
	return values.some((candidate) => candidate === value);
}

function readable(source: ParkingSource): source is ReadableSource {
	return isOneOf(READABLE_CAUSES, source.cause);
}

function validateDelivery({ deliveryCount, parkedAt }: ParkingDetails): void {
	if (!isDeliveryCount(deliveryCount)) {
		throw new InvalidDeadLetterError("delivery count");
	}

	if (Number.isNaN(parkedAt.getTime())) {
		throw new InvalidDeadLetterError("parked at");
	}
}

function validateUnreadable(
	{ messageId, size }: UnreadableSource,
	body: Uint8Array,
): void {
	if (messageId === "" || !messageId.isWellFormed()) {
		throw new InvalidDeadLetterError("message id");
	}

	if (!Number.isSafeInteger(size) || size < body.length) {
		throw new InvalidDeadLetterError("size");
	}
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
		...(!readable(source) && {
			messageId: source.messageId,
			size: source.size,
		}),
		destination: {
			topic: destination.topic.name,
			namespace: destination.namespace,
			subscription: destination.name,
		},
		deliveryCount,
		parkedAt: parkedAt.getTime(),
	};
}

function readSource(metadata: Record<string, unknown>): ParkingSource {
	const { cause, messageId, size } = metadata;
	if (isOneOf(READABLE_CAUSES, cause)) {
		if (messageId !== undefined || size !== undefined) {
			throw new InvalidDeadLetterError("source");
		}

		return { cause };
	}

	if (!isOneOf(UNREADABLE_CAUSES, cause)) {
		throw new InvalidDeadLetterError("source");
	}

	if (typeof messageId !== "string") {
		throw new InvalidDeadLetterError("message id");
	}

	if (typeof size !== "number") throw new InvalidDeadLetterError("size");

	return { cause, messageId, size };
}

function readDestination(destination: unknown): SubscriptionAddress {
	if (!isRecord(destination)) throw new InvalidDeadLetterError("destination");

	const { topic, namespace, subscription } = destination;
	if (
		typeof topic !== "string" ||
		typeof namespace !== "string" ||
		typeof subscription !== "string"
	) {
		throw new InvalidDeadLetterError("destination");
	}

	try {
		return new SubscriptionAddress({
			topic: new Topic(topic),
			namespace,
			name: subscription,
		});
	} catch (cause) {
		throw new InvalidDeadLetterError("destination", cause);
	}
}

function decodeMetadata(encoded: Uint8Array): unknown {
	try {
		return JSON.parse(decoder.decode(encoded));
	} catch (cause) {
		throw new InvalidDeadLetterError("metadata", cause);
	}
}

function readMetadata(metadata: unknown): ParkingDetails {
	if (!isRecord(metadata)) throw new InvalidDeadLetterError("metadata");

	const { deliveryCount, parkedAt } = metadata;
	if (
		typeof deliveryCount !== "number" ||
		typeof parkedAt !== "number" ||
		!Number.isInteger(parkedAt)
	) {
		throw new InvalidDeadLetterError("metadata");
	}

	return {
		source: readSource(metadata),
		destination: readDestination(metadata.destination),
		deliveryCount,
		parkedAt: new Date(parkedAt),
	};
}

export class DeadLetter {
	readonly body: Uint8Array;
	readonly details: ParkingDetails;
	readonly eventId?: EventId;
	private readonly metadata: Uint8Array;

	constructor(props: {
		readonly body: Uint8Array;
		readonly details: ParkingDetails;
	}) {
		const { body, details } = props;

		validateDelivery(details);
		if (readable(details.source)) {
			this.eventId = envelopeIn(body).id;
		} else {
			validateUnreadable(details.source, body);
		}

		const metadata = encoder.encode(JSON.stringify(writeMetadata(details)));

		validateFrameSize(metadata, MAX_METADATA_BYTES);

		this.body = body.subarray(
			0,
			MAX_PARKING_FRAME_BYTES - HEADER_BYTES - metadata.length,
		);
		this.details = details;
		this.metadata = metadata;
	}

	get size(): number {
		return readable(this.details.source)
			? this.body.length
			: this.details.source.size;
	}

	toBytes(): Uint8Array {
		const { body, metadata } = this;
		const bodyOffset = HEADER_BYTES + metadata.length;
		const frame = new Uint8Array(bodyOffset + body.length);
		const view = new DataView(frame.buffer);

		view.setUint8(0, VERSION);
		view.setUint16(METADATA_LENGTH_OFFSET, metadata.length);
		frame.set(metadata, HEADER_BYTES);
		frame.set(body, bodyOffset);

		return frame;
	}

	static parse(bytes: Uint8Array): DeadLetter {
		validateFrameSize(bytes, MAX_PARKING_FRAME_BYTES);

		if (bytes.length < HEADER_BYTES) {
			throw new TruncatedDeadLetterError(bytes.length);
		}

		const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
		const version = view.getUint8(0);
		if (version !== VERSION) {
			throw new UnsupportedDeadLetterVersionError(version);
		}

		const metadataLength = view.getUint16(METADATA_LENGTH_OFFSET);
		const metadataEnd = HEADER_BYTES + metadataLength;
		if (bytes.length < metadataEnd) {
			throw new TruncatedDeadLetterError(bytes.length);
		}

		const metadata = decodeMetadata(bytes.subarray(HEADER_BYTES, metadataEnd));

		return new DeadLetter({
			body: new Uint8Array(bytes.subarray(metadataEnd)),
			details: readMetadata(metadata),
		});
	}
}
