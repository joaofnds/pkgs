import { CausedError } from "./caused-error";
import { LostResources } from "./retention-sweep";

export interface TopologyLoss {
	readonly lost: LostResources;
	readonly cause?: unknown;
}

export class TopologyLostError extends CausedError {
	readonly lost: LostResources;

	constructor({ lost, cause }: TopologyLoss) {
		super("topology lost: a stream or position flume declared is gone", cause);
		this.name = "TopologyLostError";
		this.lost = lost;
	}
}
