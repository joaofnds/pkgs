import { EventId } from "../domain/event-id";

export type PublishRejectedCause =
	| "frame-too-large"
	| "not-declared"
	| "lost"
	| "retired"
	| "unsupported-record-version"
	| "invalid-record";

export class PublishRejectedError extends Error {
	declare readonly cause: PublishRejectedCause;

	constructor(
		cause: PublishRejectedCause,
		readonly eventId: EventId,
	) {
		super(`publish rejected: ${cause}`, { cause });
		this.name = "PublishRejectedError";
	}
}
