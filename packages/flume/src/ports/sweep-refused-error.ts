import { CausedError } from "./caused-error";

export type SweepRefusedReason = "memory" | "permission";

export class SweepRefusedError extends CausedError {
	constructor(
		readonly reason: SweepRefusedReason,
		cause?: unknown,
	) {
		super(`sweep refused: ${reason}`, cause);
		this.name = "SweepRefusedError";
	}
}
