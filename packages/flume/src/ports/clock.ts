export const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

export type CancelTimer = () => void;

export interface Clock {
	now(): Date;
	monotonicNow(): number;
	after(delayMs: number, wake: () => void): CancelTimer;
}
