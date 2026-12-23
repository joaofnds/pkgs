import { TopologyLostError } from "./topology-lost-error";

export class ParkingLostError extends TopologyLostError {
	constructor(cause?: unknown) {
		super(cause, ["parking"]);
		this.name = "ParkingLostError";
	}
}
