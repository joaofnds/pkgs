import { EmittedEvent } from "./emitted-event";
import { PublishError } from "./publish-error";

export type PublishRefusedReason =
	| "disconnected"
	| "record-unavailable"
	| "window-full"
	| "full"
	| "memory"
	| "eviction-policy"
	| "unavailable";

const MEANING: Readonly<Record<PublishRefusedReason, string>> = {
	disconnected: "the connection to the server is down",
	"record-unavailable":
		"the topic's record, or how much the topic holds, could not be read",
	"window-full": "the emits before it left no room until its deadline",
	full: "the topic holds as much as its retention allows",
	memory: "the server is close to its memory limit",
	"eviction-policy": "the server's eviction policy can delete events",
	unavailable: "the server cannot store events right now",
};

/** Nothing was stored, and the same emit can succeed later. */
export class PublishRefusedError extends PublishError {
	constructor(
		readonly reason: PublishRefusedReason,
		event: EmittedEvent,
		cause?: unknown,
	) {
		super(event, `was refused (${reason}): ${MEANING[reason]}`, cause);
		this.name = "PublishRefusedError";
	}
}
