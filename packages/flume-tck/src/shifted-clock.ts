import { CancelTimer, Clock, SystemClock } from "@joaofnds/flume";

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
