import { EmittedEvent } from "./emitted-event";
import { PublishError } from "./publish-error";

export type PublishRejectedReason =
	| "frame-too-large"
	| "not-declared"
	| "lost"
	| "retired"
	| "permission"
	| "unsupported-record-version"
	| "invalid-record";

const MEANING: Readonly<Record<PublishRejectedReason, string>> = {
	"frame-too-large": "it is larger than an event can be",
	"not-declared": "no service has declared that topic yet, so check its name",
	lost: "the topic was declared, and the server no longer has it",
	retired: "the topic was retired",
	permission: "the credentials do not allow it",
	"unsupported-record-version":
		"a newer version of flume wrote the topic's record",
	"invalid-record": "the topic's record is damaged",
};

/** Nothing was stored, and the same emit fails until its cause is fixed. */
export class PublishRejectedError extends PublishError {
	constructor(
		readonly reason: PublishRejectedReason,
		event: EmittedEvent,
		cause?: unknown,
	) {
		super(event, `was rejected (${reason}): ${MEANING[reason]}`, cause);
		this.name = "PublishRejectedError";
	}
}
