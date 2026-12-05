import { withCause } from "./observe-failure";

export type TopologyWriteRefusedReason = "memory";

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
