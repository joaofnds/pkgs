import { ConsumerFailure, ConsumerState } from "../ports/consumer-observation";
import { ParkingLostError } from "../ports/parking-lost-error";
import { LostResources } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import { SubscriptionEnding } from "./topology-end";

export function failedBy(cause: unknown): ConsumerFailure {
	return { status: "terminal", reason: "failed", cause };
}

export function endedBy(ending: SubscriptionEnding): ConsumerFailure {
	if (ending.reason !== "lost")
		return { status: "terminal", reason: ending.reason };

	return {
		status: "terminal",
		reason: ending.reason,
		cause: lossOf(ending.lost),
	};
}

export function isLoss(state: ConsumerState): boolean {
	return state.status === "terminal" && state.reason === "lost";
}

export function resourcesLostBy({ cause }: ConsumerFailure): LostResources {
	if (cause instanceof TopologyLostError) return cause.lost;

	return ["messages"];
}

function lossOf(lost: LostResources): TopologyLostError {
	if (lost.length === 1 && lost[0] === "parking") return new ParkingLostError();

	return new TopologyLostError(undefined, lost);
}
