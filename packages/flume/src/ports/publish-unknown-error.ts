import { EventId } from "../domain/event-id";
import { CausedError } from "./caused-error";

export type PublishUnknownReason = "deadline" | "unclassified";

export class PublishUnknownError extends CausedError {
	constructor(reason: "deadline", eventId: EventId);
	constructor(reason: "unclassified", eventId: EventId, cause: unknown);
	constructor(
		readonly reason: PublishUnknownReason,
		readonly eventId: EventId,
		cause?: unknown,
	) {
		super(`publish outcome unknown: ${reason}`, cause);
		this.name = "PublishUnknownError";
	}
}
