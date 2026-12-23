import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { requireTimerDelay } from "./require-timer-delay";

export const MAX_PARKED_LIMIT = 100;
const DEFAULT_PARKED_DEADLINE_MS = 30_000;

export interface ParkedOptions {
	/** How many parked messages to list or redrive, from 1 through `MAX_PARKED_LIMIT`. */
	readonly limit: number;
	/** The position of a message an earlier call returned; the call starts after it. */
	readonly after?: string;
	readonly signal?: AbortSignal;
	readonly deadlineMs?: number;
}

export type ParkingOperation = "parked" | "redrive";

export function parseParkedOptions(
	operation: ParkingOperation,
	{
		limit,
		after,
		signal,
		deadlineMs = DEFAULT_PARKED_DEADLINE_MS,
		...unsupported
	}: ParkedOptions,
) {
	refuseUnsupportedOptions(unsupported, operation);
	requireTimerDelay(`${operation}.deadlineMs`, deadlineMs);
	requireParkedLimit(`${operation}.limit`, limit);

	return { page: { limit, after }, signal, deadlineMs };
}

function requireParkedLimit(field: string, limit: number): void {
	if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PARKED_LIMIT)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_PARKED_LIMIT}`,
		});
}
