import { EventId } from "../domain/event-id";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";

export function publishFailureOfRead(
	cause: unknown,
	eventId: EventId,
): PublishRefusedError | PublishRejectedError {
	if (!(cause instanceof TopologyReadRefusedError)) {
		return new PublishRefusedError("record-unavailable", eventId, cause);
	}

	switch (cause.reason) {
		case "permission":
			return new PublishRejectedError("permission", eventId, cause.cause);
		case "disconnected":
			return new PublishRefusedError("disconnected", eventId, cause.cause);
		case "unavailable":
			return new PublishRefusedError(
				"record-unavailable",
				eventId,
				cause.cause,
			);
	}
}
