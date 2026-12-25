import { SystemClock } from "../clock/system-clock";
import { wholeTimerDelay } from "../clock/timer-delay";
import { CancelTimer, Clock } from "../ports/clock";

interface FakeTimer {
	readonly due: number;
	readonly wake: () => void;
}

const MONOTONIC_START_MS = 1_000;

/**
 * Stands still until a test calls `advance`, which wakes the timers that came
 * due, or `set`, which wakes none.
 */
export class FakeClock implements Clock {
	private readonly start: Date;
	private readonly timers = new Set<FakeTimer>();
	private monotonicMs = MONOTONIC_START_MS;
	private current: Date;

	constructor(start: Date = new Date(0)) {
		this.start = start;
		this.current = start;
	}

	reset(): void {
		this.timers.clear();
		this.monotonicMs = MONOTONIC_START_MS;
		this.current = this.start;
	}

	now(): Date {
		return this.current;
	}

	monotonicNow(): number {
		return this.monotonicMs;
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		const timer = { due: this.monotonicMs + wholeTimerDelay(delayMs), wake };

		this.timers.add(timer);

		return () => this.timers.delete(timer);
	}

	turnEnd(): Promise<void> {
		return new SystemClock().turnEnd();
	}

	get pendingTimers(): number {
		return this.timers.size;
	}

	set(date: Date): void {
		this.current = date;
	}

	advance(ms: number): void {
		if (!Number.isFinite(ms) || ms < 0) {
			throw new RangeError("elapsed time must be finite and nonnegative");
		}

		const until = this.monotonicMs + ms;

		while (true) {
			const timer = this.maybeNextDue(until);
			if (!timer) break;

			this.timers.delete(timer);
			this.moveTo(timer.due);
			timer.wake();
		}

		this.moveTo(until);
	}

	private maybeNextDue(until: number): FakeTimer | undefined {
		let next: FakeTimer | undefined;
		for (const timer of this.timers) {
			if (timer.due <= until && (!next || timer.due < next.due)) next = timer;
		}

		return next;
	}

	private moveTo(monotonicMs: number): void {
		if (monotonicMs <= this.monotonicMs) return;

		this.current = new Date(
			this.current.getTime() + monotonicMs - this.monotonicMs,
		);
		this.monotonicMs = monotonicMs;
	}
}
