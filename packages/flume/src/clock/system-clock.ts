import { wholeTimerDelay } from "../clock/timer-delay";
import { CancelTimer, Clock } from "../ports/clock";

export class SystemClock implements Clock {
	now(): Date {
		return new Date();
	}

	monotonicNow(): number {
		return performance.now();
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		const timer = setTimeout(wake, wholeTimerDelay(delayMs));

		return () => clearTimeout(timer);
	}

	turnEnd(): Promise<void> {
		return new Promise((resolve) => setImmediate(resolve));
	}
}
