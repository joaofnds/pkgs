import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
} from "@joaofnds/flume";
import { isErrorCode } from "./redis-connection";

/** Replies a server gives to a write it did not run because of its own state, which can change without anything about the topic changing. */
const UNAVAILABLE_REPLIES = [
	"LOADING",
	"BUSY",
	"MASTERDOWN",
	"READONLY",
	"NOREPLICAS",
	"MISCONF",
];

/** The publish error a server's error reply to an emit's write stands for, or the reply itself when it stands for none. */
export function publishFailureOf(cause: unknown, eventId: EventId): unknown {
	if (isErrorCode(cause, "NOPERM"))
		return new PublishRejectedError("permission", eventId, cause);

	if (isErrorCode(cause, "OOM"))
		return new PublishRefusedError("memory", eventId, cause);

	if (isErrorCode(cause, "WRONGTYPE"))
		return new PublishRejectedError("lost", eventId, cause);

	if (UNAVAILABLE_REPLIES.some((code) => isErrorCode(cause, code)))
		return new PublishRefusedError("unavailable", eventId, cause);

	return cause;
}
