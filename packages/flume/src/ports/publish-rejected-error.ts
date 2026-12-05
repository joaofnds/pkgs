import { EventId } from "../domain/event-id";
import { withCause } from "./observe-failure";

export type PublishRejectedReason =
	| "frame-too-large"
	| "not-declared"
	| "lost"
	| "retired"
	| "permission"
	| "unsupported-record-version"
	| "invalid-record";

export class PublishRejectedError extends Error {
	constructor(
		readonly reason: PublishRejectedReason,
		readonly eventId: EventId,
		cause?: unknown,
	) {
		super(
			withCause(`publish rejected: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "PublishRejectedError";
	}
}
