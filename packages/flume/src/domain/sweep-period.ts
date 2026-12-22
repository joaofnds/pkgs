const LONGEST_SWEEP_PERIOD_MS = 60_000;
const SWEEPS_PER_AGE = 10;

/** The longest an instance waits between two sweeps of a topic that keeps events for `maxAgeMs`. */
export function sweepPeriodMs(maxAgeMs: number): number {
	return Math.ceil(
		Math.min(LONGEST_SWEEP_PERIOD_MS, maxAgeMs / SWEEPS_PER_AGE),
	);
}
