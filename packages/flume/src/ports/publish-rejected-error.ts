import { EventId } from "../domain/event-id";
import { CausedError } from "./caused-error";

export type PublishRejectedReason =
	| "frame-too-large"
	| "not-declared"
	| "lost"
	| "retired"
	| "permission"
	| "unsupported-record-version"
	| "invalid-record";

export class PublishRejectedError extends CausedError {
	constructor(
		readonly reason: PublishRejectedReason,
		readonly eventId: EventId,
		cause?: unknown,
	) {
		super(`publish rejected: ${reason}`, cause);
		this.name = "PublishRejectedError";
	}
}
