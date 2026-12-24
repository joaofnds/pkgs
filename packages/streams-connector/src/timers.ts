import { Ticker } from "@joaofnds/throughput";

export interface Timers {
	/** Settles after `ms`, or as soon as `signal` aborts. */
	pause(ms: number, signal: AbortSignal): Promise<void>;

	/** Pauses for `ms` to twice `ms`, so callers that failed together retry apart. */
	pauseBeforeRetry(ms: number, signal: AbortSignal): Promise<void>;

	ticker(): Ticker;

	now(): number;
}
