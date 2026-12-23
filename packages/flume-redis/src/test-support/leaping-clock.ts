import { CancelTimer, Clock } from "@joaofnds/flume";
import { FakeClock } from "@joaofnds/flume/testing";

export class LeapingClock implements Clock {
	private readonly clock = new FakeClock();

	reset(): void {
		this.clock.reset();
	}

	now(): Date {
		return this.clock.now();
	}

	monotonicNow(): number {
		return this.clock.monotonicNow();
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		const cancel = this.clock.after(delayMs, wake);

		queueMicrotask(() => this.clock.advance(delayMs));

		return cancel;
	}

	turnEnd(): Promise<void> {
		return this.clock.turnEnd();
	}
}
