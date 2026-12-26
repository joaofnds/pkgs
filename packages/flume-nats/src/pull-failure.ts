import {
	ClosedConnectionError,
	InvalidArgumentError,
	PermissionViolationError,
} from "@nats-io/transport-node";

import { isMissing } from "./request-failures";

export type PullFailure = "lost" | "permission" | "permanent" | "transient";

export function classifyPullError(cause: unknown): PullFailure {
	if (isMissing(cause)) return "lost";

	if (cause instanceof PermissionViolationError) return "permission";

	if (
		cause instanceof ClosedConnectionError ||
		cause instanceof InvalidArgumentError
	) {
		return "permanent";
	}

	return "transient";
}
