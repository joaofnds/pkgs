import { CausedError } from "../ports/caused-error";

export type ParkingRejectedReason =
	| "not-declared"
	| "retired"
	| "broadcast"
	| "unsupported-record-version"
	| "invalid-record";

/** The subscription's record entries leave its parked messages nothing a call can act on. */
export class ParkingRejectedError extends CausedError {
	constructor(
		readonly reason: ParkingRejectedReason,
		cause?: unknown,
	) {
		super(`parking rejected: ${reason}`, cause);
		this.name = "ParkingRejectedError";
	}
}
