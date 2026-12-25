import {
	EventId,
	PublishRefusedError,
	PublishRejectedError,
} from "@joaofnds/flume";
import { clearsByItself, isErrorCode } from "./reply-codes";

export function publishFailureOf(cause: unknown, eventId: EventId): unknown {
	if (isErrorCode(cause, "NOPERM")) {
		return new PublishRejectedError("permission", eventId, cause);
	}

	if (isErrorCode(cause, "OOM")) {
		return new PublishRefusedError("memory", eventId, cause);
	}

	if (isErrorCode(cause, "WRONGTYPE")) {
		return new PublishRejectedError("lost", eventId, cause);
	}

	if (clearsByItself(cause)) {
		return new PublishRefusedError("unavailable", eventId, cause);
	}

	return cause;
}
