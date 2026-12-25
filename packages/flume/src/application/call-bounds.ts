import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { requireTimerDelay } from "./require-timer-delay";

const DEFAULT_CALL_DEADLINE_MS = 30_000;

export interface CallBounds {
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

export function parseCallBounds(
	operation: string,
	{ signal, deadlineMs = DEFAULT_CALL_DEADLINE_MS }: CallBounds,
) {
	requireTimerDelay(`${operation}.deadlineMs`, deadlineMs);

	if (signal !== undefined && !(signal instanceof AbortSignal)) {
		throw new InvalidFlumeConfigurationError({
			field: `${operation}.signal`,
			requirement: "an AbortSignal",
		});
	}

	return { signal, deadlineMs };
}
