import { CancelTimer, Clock, SystemClock } from "@joaofnds/flume";

/** The system clock with its wall time moved by a shift a case can change, as an instance clock that drifts from the server's would be; its monotonic time and timers stay the system's. */
export class ShiftedClock implements Clock {
	private readonly system = new SystemClock();

	constructor(private shiftMs = 0) {}

	shift(byMs: number): void {
		this.shiftMs += byMs;
	}

	now(): Date {
		return new Date(this.system.now().getTime() + this.shiftMs);
	}

	monotonicNow(): number {
		return this.system.monotonicNow();
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		return this.system.after(delayMs, wake);
	}
}
