import { assertTimerDelay, CancelTimer, Clock } from "../ports/clock";

export class SystemClock implements Clock {
	now(): Date {
		return new Date();
	}

	monotonicNow(): number {
		return performance.now();
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		assertTimerDelay(delayMs);
		const timer = setTimeout(wake, delayMs);

		return () => clearTimeout(timer);
	}
}
