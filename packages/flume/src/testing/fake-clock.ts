import { Clock } from "../ports/clock";

export class FakeClock implements Clock {
	private elapsed = 0;
	private current: Date;

	constructor(start: Date = new Date(0)) {
		this.current = start;
	}

	now(): Date {
		return this.current;
	}

	monotonicNow(): number {
		return this.elapsed;
	}

	set(date: Date): void {
		this.current = date;
	}

	advance(ms: number): void {
		if (!Number.isFinite(ms) || ms < 0)
			throw new RangeError("elapsed time must be finite and nonnegative");
		this.current = new Date(this.current.getTime() + ms);
		this.elapsed += ms;
	}
}
