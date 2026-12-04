import { EventId } from "../domain/event-id";

export type PublishRefusedCause =
	"disconnected" | "window-full" | "full" | "memory" | "eviction-policy";

export class PublishRefusedError extends Error {
	declare readonly cause: PublishRefusedCause;

	constructor(
		cause: PublishRefusedCause,
		readonly eventId: EventId,
	) {
		super(`publish refused: ${cause}`, { cause });
		this.name = "PublishRefusedError";
	}
}
