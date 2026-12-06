import { EventId } from "../domain/event-id";
import { withCause } from "./observe-failure";

export type PublishRefusedReason =
	| "disconnected"
	| "record-unavailable"
	| "window-full"
	| "full"
	| "memory"
	| "eviction-policy"
	| "unavailable";

export class PublishRefusedError extends Error {
	constructor(
		readonly reason: PublishRefusedReason,
		readonly eventId: EventId,
		cause?: unknown,
	) {
		super(
			withCause(`publish refused: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "PublishRefusedError";
	}
}
