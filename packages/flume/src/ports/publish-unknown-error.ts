import { EventId } from "../domain/event-id";
import { observeFailure } from "./observe-failure";

export class PublishUnknownError extends Error {
	constructor(
		cause: unknown,
		readonly eventId: EventId,
	) {
		super(
			`publish outcome unknown: ${cause === "deadline" ? cause : observeFailure(cause).message}`,
			{ cause },
		);
		this.name = "PublishUnknownError";
	}
}
