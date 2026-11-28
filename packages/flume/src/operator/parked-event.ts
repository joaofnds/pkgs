import { Envelope } from "../application/envelope";
import { DeadLetter } from "../domain/dead-letter";
import { InvalidDeadLetterError } from "../domain/invalid-dead-letter-error";
import type { Topic } from "../domain/topic";
import type { ParkingEntry } from "./parking-transport";
import { replayBodyHash } from "./replay-intent";

export interface ParkedEvent {
	readonly position: string;
	readonly destination: string;
	readonly eventId: string;
	readonly episode: string;
	readonly bodyHash: string;
}

export function readParkedEvent(member: Topic, entry: ParkingEntry) {
	if (!member.parking || !entry.frame)
		throw new InvalidDeadLetterError("parking source");
	const letter = DeadLetter.parse(entry.frame);
	const destination = member.key();
	if (letter.details.destination !== destination)
		throw new InvalidDeadLetterError("destination");
	if (letter.details.source.cause === "invalid-envelope") return undefined;
	const eventId = Envelope.parse(letter.body).id.key();
	if (eventId !== letter.details.source.eventId)
		throw new InvalidDeadLetterError("event identity");
	const event: ParkedEvent = {
		position: entry.position,
		destination,
		eventId,
		episode: JSON.stringify([eventId, letter.details.replayId ?? null]),
		bodyHash: replayBodyHash(letter.body),
	};
	return { event, body: letter.body };
}
