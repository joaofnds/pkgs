import { CausedError } from "./caused-error";

export type SweepRefusedReason = "memory" | "permission";

/** The broker refused a step of the retention sweep, and removed nothing that step would have counted. */
export class SweepRefusedError extends CausedError {
	constructor(
		readonly reason: SweepRefusedReason,
		cause?: unknown,
	) {
		super(`sweep refused: ${reason}`, cause);
		this.name = "SweepRefusedError";
	}
}
