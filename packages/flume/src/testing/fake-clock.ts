import { assertTimerDelay } from "../clock/timer-delay";
import { CancelTimer, Clock } from "../ports/clock";

interface FakeTimer {
	readonly due: number;
	readonly wake: () => void;
}

export class FakeClock implements Clock {
	private elapsed = 0;
	private current: Date;
	private readonly timers = new Set<FakeTimer>();

	constructor(start: Date = new Date(0)) {
		this.current = start;
	}

	now(): Date {
		return this.current;
	}

	monotonicNow(): number {
		return this.elapsed;
	}

	after(delayMs: number, wake: () => void): CancelTimer {
		assertTimerDelay(delayMs);
		const timer = { due: this.elapsed + delayMs, wake };
		this.timers.add(timer);

		return () => this.timers.delete(timer);
	}

	get pendingTimers(): number {
		return this.timers.size;
	}

	set(date: Date): void {
		this.current = date;
	}

	advance(ms: number): void {
		if (!Number.isFinite(ms) || ms < 0)
			throw new RangeError("elapsed time must be finite and nonnegative");

		const until = this.elapsed + ms;
		while (true) {
			const timer = this.nextDue(until);
			if (!timer) break;

			this.timers.delete(timer);
			this.moveTo(timer.due);
			timer.wake();
		}

		this.moveTo(until);
	}

	private nextDue(until: number): FakeTimer | undefined {
		let next: FakeTimer | undefined;
		for (const timer of this.timers)
			if (timer.due <= until && (!next || timer.due < next.due)) next = timer;

		return next;
	}

	private moveTo(elapsed: number): void {
		if (elapsed <= this.elapsed) return;

		this.current = new Date(this.current.getTime() + elapsed - this.elapsed);
		this.elapsed = elapsed;
	}
}
