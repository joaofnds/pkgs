import { withCause } from "./observe-failure";

/** Why the broker takes no write for now: it is out of memory, or no server answers for what the write names. */
export type TopologyWriteRefusedReason = "memory" | "unavailable";

export class TopologyWriteRefusedError extends Error {
	constructor(
		readonly reason: TopologyWriteRefusedReason,
		cause?: unknown,
	) {
		super(
			withCause(`topology write refused: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "TopologyWriteRefusedError";
	}
}
