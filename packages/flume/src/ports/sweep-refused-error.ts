import { withCause } from "./observe-failure";

export type SweepRefusedReason = "memory" | "permission";

/** The broker refused a step of the retention sweep, and removed nothing that step would have counted. */
export class SweepRefusedError extends Error {
	constructor(
		readonly reason: SweepRefusedReason,
		cause?: unknown,
	) {
		super(
			withCause(`sweep refused: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "SweepRefusedError";
	}
}
