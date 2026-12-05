import { withCause } from "../ports/observe-failure";

export type ParkingRejectedReason =
	| "not-declared"
	| "retired"
	| "broadcast"
	| "unsupported-record-version"
	| "invalid-record";

/** The subscription's record entries leave its parked messages nothing a call can act on. */
export class ParkingRejectedError extends Error {
	constructor(
		readonly reason: ParkingRejectedReason,
		cause?: unknown,
	) {
		super(
			withCause(`parking rejected: ${reason}`, cause),
			cause === undefined ? undefined : { cause },
		);
		this.name = "ParkingRejectedError";
	}
}
