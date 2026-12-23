import { EventId } from "../domain/event-id";
import { CausedError } from "./caused-error";

export type PublishRefusedReason =
	| "disconnected"
	| "record-unavailable"
	| "window-full"
	| "full"
	| "memory"
	| "eviction-policy"
	| "unavailable";

export class PublishRefusedError extends CausedError {
	constructor(
		readonly reason: PublishRefusedReason,
		readonly eventId: EventId,
		cause?: unknown,
	) {
		super(`publish refused: ${reason}`, cause);
		this.name = "PublishRefusedError";
	}
}
