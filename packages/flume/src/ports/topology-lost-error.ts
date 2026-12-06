import { LostResources } from "./retention-sweep";

export class TopologyLostError extends Error {
	constructor(
		cause?: unknown,
		readonly lost: LostResources = ["messages"],
	) {
		super("topology lost: a stream or position flume declared is gone", {
			cause,
		});
		this.name = "TopologyLostError";
	}
}
