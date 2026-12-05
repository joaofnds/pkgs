import {
	ConsumerNotification,
	JetStreamApiCodes,
	JetStreamApiError,
} from "@nats-io/jetstream";
import {
	ClosedConnectionError,
	InvalidArgumentError,
	PermissionViolationError,
} from "@nats-io/transport-node";

const MISSING_RESOURCE_NOTICES: ReadonlySet<ConsumerNotification["type"]> =
	new Set(["consumer_deleted", "consumer_not_found", "stream_not_found"]);

const MISSING_RESOURCE_CODES: ReadonlySet<number> = new Set([
	JetStreamApiCodes.ConsumerNotFound,
	JetStreamApiCodes.StreamNotFound,
]);

/** Resolves true once a pull reports its consumer or stream gone, and false when its notices end. */
export async function reportsMissingResource(
	notices: AsyncIterable<ConsumerNotification>,
): Promise<boolean> {
	for await (const notice of notices) {
		if (MISSING_RESOURCE_NOTICES.has(notice.type)) return true;
	}
	return false;
}

export type PullEnding = "lost" | "failed" | "transient";

export function classifyPullError(cause: unknown): PullEnding {
	if (
		cause instanceof JetStreamApiError &&
		MISSING_RESOURCE_CODES.has(cause.code)
	)
		return "lost";
	if (
		cause instanceof PermissionViolationError ||
		cause instanceof ClosedConnectionError ||
		cause instanceof InvalidArgumentError
	)
		return "failed";

	return "transient";
}
