import { EventId } from "../domain/event-id";
import { observeFailure } from "./observe-failure";

export type PublishUnknownCause = "deadline" | "unclassified";

export class PublishUnknownError extends Error {
	declare readonly cause: PublishUnknownCause;

	constructor(cause: "deadline", eventId: EventId);
	constructor(cause: "unclassified", eventId: EventId, thrown: unknown);
	constructor(
		cause: PublishUnknownCause,
		readonly eventId: EventId,
		readonly thrown?: unknown,
	) {
		super(
			`publish outcome unknown: ${PublishUnknownError.describe(cause, thrown)}`,
			{
				cause,
			},
		);
		this.name = "PublishUnknownError";
	}

	private static describe(cause: PublishUnknownCause, thrown: unknown): string {
		if (cause === "deadline") return cause;

		const failure = observeFailure(thrown);
		return `${failure.name}: ${failure.message}`;
	}
}
