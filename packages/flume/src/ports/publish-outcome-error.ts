import { EventId } from "../domain/event-id";

export type PublishFailureOutcome = "refused" | "rejected" | "unknown";

export class PublishOutcomeError extends Error {
	constructor(
		readonly outcome: PublishFailureOutcome,
		cause: unknown,
		readonly eventId?: EventId,
	) {
		super(`publish outcome: ${outcome}`, { cause });
		this.name = "PublishOutcomeError";
	}
}
