export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export type CancelTimer = () => void;

export interface Clock {
	now(): Date;
	monotonicNow(): number;
	/** Calls `wake` once, about `delayMs` from now. A delay may hold part of a millisecond, and Node's timers can wake up to one millisecond early on `monotonicNow`. */
	after(delayMs: number, wake: () => void): CancelTimer;
	/** Settles once the work already able to run has run. */
	turnEnd(): Promise<void>;
}
