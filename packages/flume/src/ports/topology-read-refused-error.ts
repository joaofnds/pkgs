import { CausedError } from "./caused-error";

export type TopologyReadRefusedReason =
	"disconnected" | "permission" | "unavailable";

const MEANING: Readonly<Record<TopologyReadRefusedReason, string>> = {
	disconnected: "the connection to the server is down",
	permission: "the credentials do not allow it",
	unavailable: "the server cannot answer right now",
};

export class TopologyReadRefusedError extends CausedError {
	constructor(
		readonly reason: TopologyReadRefusedReason,
		cause?: unknown,
	) {
		super(`topology read refused (${reason}): ${MEANING[reason]}`, cause);
		this.name = "TopologyReadRefusedError";
	}
}
