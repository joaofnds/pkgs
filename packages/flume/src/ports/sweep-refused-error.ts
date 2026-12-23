import { CausedError } from "./caused-error";

export type SweepRefusedReason = "memory" | "permission";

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
	const message = `sweep refused for ${reason}`;
	if (steps.length === 0) return message;

	return `${message}: ${steps.join(", ")}`;
}
