import { CancelTimer, Clock } from "@joaofnds/flume";

export class ShiftedClock implements Clock {
	constructor(
		private readonly inner: Clock,
		private readonly shiftMs: number,
	) {}

	now(): Date {
		return new Date(this.inner.now().getTime() + this.shiftMs);
	}

	monotonicNow(): number {
		return this.inner.monotonicNow();
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		return this.inner.after(delayMs, wake);
	}

	turnEnd(): Promise<void> {
		return this.inner.turnEnd();
	}
}
