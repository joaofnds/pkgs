import { MIN_LEASE_MS } from "@joaofnds/flume/testing";

/** The shortest delays of the first two retries come to more than the longest delay of a first retry. */
export const RUNS_OUTLASTING_A_FIRST_RETRY = 3;

const RETRY_INITIAL_MS = 1_000;
const RETRY_MULTIPLIER = 2;
const JITTER_LOWER_FRACTION = 0.5;

export function nominalRetryDelayMs(failedAttempt: number): number {
	return Math.min(
		MIN_LEASE_MS,
		RETRY_INITIAL_MS * RETRY_MULTIPLIER ** (failedAttempt - 1),
	);
}

export function earliestRetryStartMs(failedAttempt: number): number {
	return Math.ceil(nominalRetryDelayMs(failedAttempt) * JITTER_LOWER_FRACTION);
}

export function latestRetryStartMs({
	failedAttempt,
	retryLatenessMs,
}: {
	readonly failedAttempt: number;
	readonly retryLatenessMs: number;
}): number {
	return nominalRetryDelayMs(failedAttempt) + retryLatenessMs;
}

export function retryBudgetMs({
	attempts,
	retryLatenessMs,
}: {
	readonly attempts: number;
	readonly retryLatenessMs: number;
}): number {
	return Array.from({ length: attempts - 1 }, (_, index) =>
		latestRetryStartMs({ failedAttempt: index + 1, retryLatenessMs }),
	).reduce((budgetMs, startMs) => budgetMs + startMs, 0);
}
