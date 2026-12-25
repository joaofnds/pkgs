import { DeadLetter, ParkingCause } from "../domain/dead-letter";
import { Envelope } from "../domain/envelope";
import { FrameTooLargeError } from "../domain/frame-too-large-error";
import { InvalidDeadLetterError } from "../domain/invalid-dead-letter-error";
import { TruncatedDeadLetterError } from "../domain/truncated-dead-letter-error";
import { UnsupportedDeadLetterVersionError } from "../domain/unsupported-dead-letter-version-error";
import { Bytes, Codec } from "../ports/codec";
import { ParkedEntry } from "../ports/parking-store";

interface ParkedContent {
	/** Absent, as is `producer`, from a message Flume did not write. */
	readonly eventId?: string;
	readonly producer?: string;
	/** What the codec reads from `body`. Absent when `codecError` says why. */
	readonly payload?: unknown;
	readonly codecError?: unknown;
	/** The payload as its codec wrote it, or a message Flume did not write. */
	readonly body: Bytes;
	/** More than `body` holds when a message was too large to park whole. */
	readonly size: number;
}

export interface ParkedDeadLetter extends ParkedContent {
	readonly kind: "dead-letter";
	readonly position: string;
	readonly cause: ParkingCause;
	readonly deliveryCount: number;
	readonly parkedAt: Date;
}

/** Damaged, or written by another version of Flume. `redrive()` skips it. */
export interface UndecodableParkedRecord {
	readonly kind: "undecodable";
	readonly position: string;
	readonly error: Error;
}

export type ParkedMessage = ParkedDeadLetter | UndecodableParkedRecord;

export function parkedMessage(entry: ParkedEntry, codec: Codec): ParkedMessage {
	const letter = deadLetterIn(entry);
	if (!(letter instanceof DeadLetter)) return letter;

	const { envelope, details, size, body } = letter;

	return {
		kind: "dead-letter",
		position: entry.position,
		cause: details.source.cause,
		deliveryCount: details.deliveryCount,
		parkedAt: details.parkedAt,
		...(envelope === undefined ? { size, body } : eventIn(envelope, codec)),
	};
}

export function deadLetterIn(
	entry: ParkedEntry,
): DeadLetter | UndecodableParkedRecord {
	const { kind, position } = entry;

	if (kind === "unreadable") {
		return { kind: "undecodable", position, error: entry.error };
	}

	try {
		return DeadLetter.parse(entry.frame);
	} catch (error) {
		if (
			error instanceof InvalidDeadLetterError ||
			error instanceof UnsupportedDeadLetterVersionError ||
			error instanceof TruncatedDeadLetterError ||
			error instanceof FrameTooLargeError
		) {
			return { kind: "undecodable", position, error };
		}

		throw error;
	}
}

function eventIn({ id, payload: body }: Envelope, codec: Codec): ParkedContent {
	const event = {
		eventId: id.value,
		producer: id.producer,
		size: body.byteLength,
		body,
	};

	try {
		return { ...event, payload: codec.decode(body) };
	} catch (codecError) {
		return { ...event, codecError };
	}
}
