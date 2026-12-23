import { CausedError } from "./caused-error";

export type TopologyReadRefusedReason =
	"disconnected" | "permission" | "unavailable";

export class TopologyReadRefusedError extends CausedError {
	constructor(
		readonly reason: TopologyReadRefusedReason,
		cause?: unknown,
	) {
		super(`topology read refused: ${reason}`, cause);
		this.name = "TopologyReadRefusedError";
	}
}
