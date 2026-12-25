import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { requireTimerDelay } from "./require-timer-delay";

const DEFAULT_CALL_DEADLINE_MS = 30_000;

export interface CallBounds {
	/** Ends the call early. What it already changed on the server can stay. */
	readonly signal?: AbortSignal;
	/** 30 seconds by default. */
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
