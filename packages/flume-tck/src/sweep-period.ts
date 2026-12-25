import {
	MIN_RETENTION_AGE_MS,
	sweepPeriodMs,
} from "@joaofnds/flume/adapter/testing";

export const SHORTEST_WINDOW_SWEEP_PERIOD_MS =
	sweepPeriodMs(MIN_RETENTION_AGE_MS);

/** With one sweep, the messages stored just after the first to pass its age may still be there. */
export const AGE_PASSED_AND_SWEPT_MS =
	MIN_RETENTION_AGE_MS + 2 * SHORTEST_WINDOW_SWEEP_PERIOD_MS;
