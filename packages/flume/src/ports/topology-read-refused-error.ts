import { withCause } from "./observe-failure";

export type TopologyReadRefusedReason = "disconnected" | "permission";

export class TopologyReadRefusedError extends Error {
	constructor(
		readonly reason: TopologyReadRefusedReason,
		cause?: unknown,
	) {
		super(
			withCause(`topology read refused: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "TopologyReadRefusedError";
	}
}

export function refusedPermission(
	cause: unknown,
): cause is TopologyReadRefusedError {
	return (
		cause instanceof TopologyReadRefusedError && cause.reason === "permission"
	);
}
