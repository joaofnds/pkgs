import {
	ClosedConnectionError,
	InvalidArgumentError,
	PermissionViolationError,
} from "@nats-io/transport-node";
import { isMissing } from "./jetstream-answers";

export type PullEnding = "lost" | "failed" | "transient";

export function classifyPullError(cause: unknown): PullEnding {
	if (isMissing(cause)) return "lost";

	if (
		cause instanceof PermissionViolationError ||
		cause instanceof ClosedConnectionError ||
		cause instanceof InvalidArgumentError
	) {
		return "failed";
	}

	return "transient";
}
