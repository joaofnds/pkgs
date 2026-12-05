import { EventId } from "../domain/event-id";
import { withCause } from "./observe-failure";

export type PublishUnknownReason = "deadline" | "unclassified";

export class PublishUnknownError extends Error {
	constructor(reason: "deadline", eventId: EventId);
	constructor(reason: "unclassified", eventId: EventId, cause: unknown);
	constructor(
		readonly reason: PublishUnknownReason,
		readonly eventId: EventId,
		cause?: unknown,
	) {
		super(
			withCause(`publish outcome unknown: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "PublishUnknownError";
	}
}
