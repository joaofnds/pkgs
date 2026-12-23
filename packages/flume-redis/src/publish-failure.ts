import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
} from "@joaofnds/flume";
import { isErrorCode } from "./reply-codes";

const UNAVAILABLE_REPLIES = [
	"LOADING",
	"BUSY",
	"MASTERDOWN",
	"READONLY",
	"NOREPLICAS",
	"MISCONF",
];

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
