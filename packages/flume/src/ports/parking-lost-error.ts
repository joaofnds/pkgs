import { TopologyLostError } from "./topology-lost-error";

export class ParkingLostError extends TopologyLostError {
	constructor(cause?: unknown) {
		super({ lost: ["parking"], cause });
		this.name = "ParkingLostError";
	}
}
