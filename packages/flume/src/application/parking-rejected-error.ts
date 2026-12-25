import { describeTarget, TopologyTarget } from "../domain/topology-target";
import { CausedError } from "../ports/caused-error";
import { END_MEANING, TopologyEndReason } from "./topology-end";

export type ParkingRejectedReason =
	Exclude<TopologyEndReason, "lost"> | "broadcast";

const MEANING: Readonly<Record<ParkingRejectedReason, string>> = {
	...END_MEANING,
	broadcast: "is broadcast, which parks no events",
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
