import { DeadLetter, ParkingCause } from "../domain/dead-letter";
import { FrameTooLargeError } from "../domain/frame-too-large-error";
import { InvalidDeadLetterError } from "../domain/invalid-dead-letter-error";
import { TruncatedDeadLetterError } from "../domain/truncated-dead-letter-error";
import { UnsupportedDeadLetterVersionError } from "../domain/unsupported-dead-letter-version-error";
import { Bytes } from "../ports/codec";
import { ParkedEntry } from "../ports/parking-store";

export interface ParkedDeadLetter {
	readonly kind: "dead-letter";
	readonly position: string;
	readonly cause: ParkingCause;
	readonly deliveryCount: number;
	readonly parkedAt: Date;
	readonly eventId?: string;
	readonly producer?: string;
	readonly size: number;
	/** Shorter than `size` when the message was too large to park whole. */
	readonly body: Bytes;
}

export interface UndecodableParkedRecord {
	readonly kind: "undecodable";
	readonly position: string;
	readonly error: Error;
}

export type ParkedMessage = ParkedDeadLetter | UndecodableParkedRecord;

export function parkedMessage(entry: ParkedEntry): ParkedMessage {
	if (entry.kind === "unreadable") {
		return {
			kind: "undecodable",
			position: entry.position,
			error: entry.error,
		};
	}

	let letter: DeadLetter;
	try {
		letter = DeadLetter.parse(entry.frame);
	} catch (error) {
		if (
			error instanceof InvalidDeadLetterError ||
			error instanceof UnsupportedDeadLetterVersionError ||
			error instanceof TruncatedDeadLetterError ||
			error instanceof FrameTooLargeError
		) {
			return { kind: "undecodable", position: entry.position, error };
		}

		throw error;
	}

	return {
		kind: "dead-letter",
		position: entry.position,
		cause: letter.details.source.cause,
		deliveryCount: letter.details.deliveryCount,
		parkedAt: letter.details.parkedAt,
		...(letter.eventId && {
			eventId: letter.eventId.value,
			producer: letter.eventId.producer,
		}),
		size: letter.size,
		body: letter.body,
	};
}
