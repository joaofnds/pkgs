import { describeTarget, TopologyTarget } from "../domain/topology-target";
import { CausedError } from "../ports/caused-error";

export type ParkingRejectedReason =
	| "not-declared"
	| "retired"
	| "broadcast"
	| "unsupported-record-version"
	| "invalid-record";

const MEANING: Readonly<Record<ParkingRejectedReason, string>> = {
	"not-declared": "was never declared",
	retired: "was retired",
	broadcast: "is broadcast, which parks no events",
	"unsupported-record-version":
		"has a record entry that a newer version of flume wrote",
	"invalid-record": "has a damaged record entry",
};

export class ParkingRejectedError extends CausedError {
	constructor(
		readonly reason: ParkingRejectedReason,
		readonly target: TopologyTarget,
		cause?: unknown,
	) {
		super(
			`parking rejected (${reason}): ${describeTarget(target)} ${MEANING[reason]}`,
			cause,
		);
		this.name = "ParkingRejectedError";
	}
}
