import {
	ConsumerFailure,
	ConsumerFailureReason,
	ConsumerState,
} from "../ports/consumer-observation";
import { ParkingLostError } from "../ports/parking-lost-error";
import { refusedPermission } from "../ports/refused-permission";
import { LostResources } from "../ports/retention-sweep";
import { TopologyLostError } from "../ports/topology-lost-error";
import { EntryEnding } from "./topology-end";

export function failureCausedBy(cause: unknown): ConsumerFailure {
	return { status: "terminal", reason: reasonOf(cause), cause };
}

export function failureOfEnding(ending: EntryEnding): ConsumerFailure {
	if (ending.reason !== "lost") return { status: "terminal", ...ending };

	return { status: "terminal", reason: "lost", cause: lossOf(ending.lost) };
}

export function isLoss(state: ConsumerState): boolean {
	return state.status === "terminal" && state.reason === "lost";
}

export function resourcesLostBy({ cause }: ConsumerFailure): LostResources {
	if (cause instanceof TopologyLostError) return cause.lost;

	return ["messages"];
}

function reasonOf(cause: unknown): ConsumerFailureReason {
	if (cause instanceof TopologyLostError) return "lost";

	if (refusedPermission(cause)) return "permission";

	return "failed";
}

function lossOf(lost: LostResources): TopologyLostError {
	if (lost.length === 1 && lost[0] === "parking") return new ParkingLostError();

	return new TopologyLostError({ lost });
}
