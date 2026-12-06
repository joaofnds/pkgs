import { MIN_RETENTION_AGE_MS } from "@joaofnds/flume";

/** The longest period a sweep of a topic with the shortest age waits, a tenth of that age. */
export const LONGEST_SWEEP_PERIOD_MS = MIN_RETENTION_AGE_MS / 10;
