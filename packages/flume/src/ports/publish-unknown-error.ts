import { EmittedEvent } from "./emitted-event";
import { PublishError } from "./publish-error";

export type PublishUnknownReason = "deadline" | "unclassified";

const MEANING: Readonly<Record<PublishUnknownReason, string>> = {
	deadline: "nothing confirmed it in time",
	unclassified: "the publish failed without saying whether it was stored",
};

/** The event may be stored, so emit it again with the same id. */
export class PublishUnknownError extends PublishError {
	constructor(reason: "deadline", event: EmittedEvent);
	constructor(reason: "unclassified", event: EmittedEvent, cause: unknown);
	constructor(
		readonly reason: PublishUnknownReason,
		event: EmittedEvent,
		cause?: unknown,
	) {
		super(event, `may be stored (${reason}): ${MEANING[reason]}`, cause);
		this.name = "PublishUnknownError";
	}
}
