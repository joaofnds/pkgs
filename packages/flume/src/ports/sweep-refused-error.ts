import { CausedError } from "./caused-error";

export type SweepRefusedReason = "memory" | "permission" | "unavailable";

const MEANING: Readonly<Record<SweepRefusedReason, string>> = {
	memory: "the server is close to its memory limit",
	permission: "the credentials do not allow it",
	unavailable: "the server cannot remove old events right now",
};

export interface SweepRefusal {
	readonly reason: SweepRefusedReason;
	readonly steps?: readonly string[];
	readonly cause?: unknown;
}

export class SweepRefusedError extends CausedError {
	readonly reason: SweepRefusedReason;
	readonly steps: readonly string[];

	constructor({ reason, steps = [], cause }: SweepRefusal) {
		super(messageOf(reason, steps), cause);
		this.name = "SweepRefusedError";
		this.reason = reason;
		this.steps = steps;
	}
}

function messageOf(
	reason: SweepRefusedReason,
	steps: readonly string[],
): string {
	const message = `sweep refused (${reason}): ${MEANING[reason]}`;
	if (steps.length === 0) return message;

	return `${message} to ${steps.join(", ")}`;
}
