import { MIN_RETENTION_AGE_MS } from "@joaofnds/flume/testing";

export const SHORTEST_WINDOW_SWEEP_PERIOD_MS = MIN_RETENTION_AGE_MS / 10;

/** Two sweeps, since the first after a message passes its age may leave the ones stored just after it. */
export const AGE_PASSED_AND_SWEPT_MS =
	MIN_RETENTION_AGE_MS + 2 * SHORTEST_WINDOW_SWEEP_PERIOD_MS;
