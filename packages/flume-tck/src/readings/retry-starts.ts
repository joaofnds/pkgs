import { TimedRun } from "../handlers/timed-run";
import { earliestRetryStartMs, latestRetryStartMs } from "../retry-curve";

export const MEASUREMENT_MARGIN_MS = 500;

export interface RetryStart {
	readonly failedAttempt: number;
	readonly afterMs: number;
	readonly earliestMs: number;
	readonly latestMs: number;
}

export function retryStarts(
	runs: readonly TimedRun[],
	retryLatenessMs: number,
): RetryStart[] {
	return runs.slice(1).map((run, index) => {
		const failed = runs[index];

		return {
			failedAttempt: failed.deliveryCount,
			afterMs: run.startedAtMs - failed.startedAtMs,
			earliestMs: earliestRetryStartMs(failed.deliveryCount),
			latestMs:
				latestRetryStartMs({
					failedAttempt: failed.deliveryCount,
					retryLatenessMs,
				}) + MEASUREMENT_MARGIN_MS,
		};
	});
}
