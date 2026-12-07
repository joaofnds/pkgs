import { MIN_LEASE_MS } from "@joaofnds/flume/testing";

const RETRY_INITIAL_MS = 1_000;
const RETRY_MULTIPLIER = 2;
const JITTER_LOWER_FRACTION = 0.5;

/** The delay before the retry that follows a failed attempt, before jitter, under the shortest lease. */
export function nominalRetryDelayMs(failedAttempt: number): number {
	return Math.min(
		MIN_LEASE_MS,
		RETRY_INITIAL_MS * RETRY_MULTIPLIER ** (failedAttempt - 1),
	);
}

/** The earliest a retry may start after the attempt it follows failed. */
export function earliestRetryStartMs(failedAttempt: number): number {
	return Math.ceil(nominalRetryDelayMs(failedAttempt) * JITTER_LOWER_FRACTION);
}

/** The latest a retry may start after the attempt it follows failed, on an adapter as late as `retryLatenessMs`. */
export function latestRetryStartMs({
	failedAttempt,
	retryLatenessMs,
}: {
	readonly failedAttempt: number;
	readonly retryLatenessMs: number;
}): number {
	return nominalRetryDelayMs(failedAttempt) + retryLatenessMs;
}
