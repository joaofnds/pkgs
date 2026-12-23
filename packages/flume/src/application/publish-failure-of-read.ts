import { EventId } from "../domain/event-id";
import { PublishRefusedError } from "../ports/publish-refused-error";
import { PublishRejectedError } from "../ports/publish-rejected-error";
import { TopologyReadRefusedError } from "../ports/topology-read-refused-error";

/** The publish failure for a read an emit makes before it sends anything, so the event is never stored. */
export function publishFailureOfRead(
	cause: unknown,
	eventId: EventId,
): PublishRefusedError | PublishRejectedError {
	if (!(cause instanceof TopologyReadRefusedError))
		return new PublishRefusedError("record-unavailable", eventId, cause);

	if (cause.reason === "permission")
		return new PublishRejectedError("permission", eventId, cause.cause);

	return new PublishRefusedError("disconnected", eventId, cause.cause);
}
