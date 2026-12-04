export type TopologyWriteRefusedCause = "memory";

export class TopologyWriteRefusedError extends Error {
	declare readonly cause: TopologyWriteRefusedCause;

	constructor(cause: TopologyWriteRefusedCause) {
		super(`topology write refused: ${cause}`, { cause });
		this.name = "TopologyWriteRefusedError";
	}
}
