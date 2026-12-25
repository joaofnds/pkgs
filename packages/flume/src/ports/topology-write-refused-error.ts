import { CausedError } from "./caused-error";

export type TopologyWriteRefusedReason =
	"memory" | "permission" | "unavailable";

const MEANING: Readonly<Record<TopologyWriteRefusedReason, string>> = {
	memory: "the server is close to its memory limit",
	permission: "the credentials do not allow it",
	unavailable: "the server cannot store it right now",
};

export class TopologyWriteRefusedError extends CausedError {
	constructor(
		readonly reason: TopologyWriteRefusedReason,
		cause?: unknown,
	) {
		super(`topology write refused (${reason}): ${MEANING[reason]}`, cause);
		this.name = "TopologyWriteRefusedError";
	}

	get clearsByItself(): boolean {
		return this.reason !== "permission";
	}
}
