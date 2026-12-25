import { EmittedEvent } from "../ports/emitted-event";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";

export function publishFailureOfRead(
	cause: unknown,
	event: EmittedEvent,
): PublishRefusedError | PublishRejectedError {
	if (!(cause instanceof TopologyReadRefusedError)) {
		return new PublishRefusedError("record-unavailable", event, cause);
	}

	switch (cause.reason) {
		case "permission":
			return new PublishRejectedError("permission", event, cause.cause);
		case "disconnected":
			return new PublishRefusedError("disconnected", event, cause.cause);
		case "unavailable":
			return new PublishRefusedError("record-unavailable", event, cause.cause);
	}
}
