import { TopologyLostError } from "./topology-lost-error";

/** A park found the subscription's parking deleted outside flume. */
export class ParkingLostError extends TopologyLostError {
	constructor(cause?: unknown) {
		super(cause);
		this.name = "ParkingLostError";
	}
}
