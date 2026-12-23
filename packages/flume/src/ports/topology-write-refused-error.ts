import { CausedError } from "./caused-error";

/** Why the broker takes no write for now: it is out of memory, or no server answers for what the write names. */
export type TopologyWriteRefusedReason = "memory" | "unavailable";

export class TopologyWriteRefusedError extends CausedError {
	constructor(
		readonly reason: TopologyWriteRefusedReason,
		cause?: unknown,
	) {
		super(`topology write refused: ${reason}`, cause);
		this.name = "TopologyWriteRefusedError";
	}
}
