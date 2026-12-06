import { TopologyLostError } from "./topology-lost-error";

/** The subscription's parking was deleted outside flume. */
export class ParkingLostError extends TopologyLostError {
	constructor(cause?: unknown) {
		super(cause, ["parking"]);
		this.name = "ParkingLostError";
	}
}
