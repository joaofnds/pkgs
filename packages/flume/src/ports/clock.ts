export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export type CancelTimer = () => void;

export interface Clock {
	now(): Date;
	monotonicNow(): number;
	after(delayMs: number, wake: () => void): CancelTimer;
}

export function assertTimerDelay(delayMs: number): void {
	if (
		!Number.isSafeInteger(delayMs) ||
		delayMs < 0 ||
		delayMs > MAX_TIMER_DELAY_MS
	)
		throw new RangeError(
			`timer delay must be an integer from 0 to ${MAX_TIMER_DELAY_MS} ms`,
		);
}
