import { ConsumerFailure, ConsumerState } from "../ports/consumer-observation";
import { ParkingLostError } from "../ports/parking-lost-error";
import { refusedPermission } from "../ports/refused-permission";
import { LostResources } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import { EntryEnding } from "./topology-end";

export function failureCausedBy(cause: unknown): ConsumerFailure {
	const reason = refusedPermission(cause) ? "permission" : "failed";

	return { status: "terminal", reason, cause };
}

export function failureOfEnding(ending: EntryEnding): ConsumerFailure {
	if (ending.reason !== "lost") {
		return { status: "terminal", reason: ending.reason };
	}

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

	return new TopologyLostError({ lost });
}
