import {
	EmittedEvent,
	PublishRefusedError,
	PublishRejectedError,
} from "@joaofnds/flume";

import { clearsByItself, isErrorCode } from "./reply-codes";

export function publishFailureOf(cause: unknown, event: EmittedEvent): unknown {
	if (isErrorCode(cause, "NOPERM")) {
		return new PublishRejectedError("permission", event, cause);
	}

	if (isErrorCode(cause, "OOM")) {
		return new PublishRefusedError("memory", event, cause);
	}

	if (isErrorCode(cause, "WRONGTYPE")) {
		return new PublishRejectedError("lost", event, cause);
	}

	if (clearsByItself(cause)) {
		return new PublishRefusedError("unavailable", event, cause);
	}

	return cause;
}
