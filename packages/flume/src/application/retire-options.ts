import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { requireTimerDelay } from "./require-timer-delay";

const DEFAULT_RETIRE_DEADLINE_MS = 30_000;

export interface RetireTarget {
	readonly topic: string;
	readonly subscription?: string;
}

export interface RetireOptions {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

export function parseRetireOptions({
	signal,
	deadlineMs = DEFAULT_RETIRE_DEADLINE_MS,
	...unsupported
}: RetireOptions) {
	refuseUnsupportedOptions(unsupported, "retire");
	requireTimerDelay("retire.deadlineMs", deadlineMs);

	return { signal, deadlineMs };
}
