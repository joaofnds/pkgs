import { CausedError } from "./caused-error";

export type TopologyWriteRefusedReason =
	"memory" | "permission" | "unavailable";

export class TopologyWriteRefusedError extends CausedError {
	constructor(
		readonly reason: TopologyWriteRefusedReason,
		cause?: unknown,
	) {
		super(`topology write refused: ${reason}`, cause);
		this.name = "TopologyWriteRefusedError";
	}

	get clearsByItself(): boolean {
		return this.reason !== "permission";
	}
}
