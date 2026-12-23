import { CancelTimer, Clock } from "../ports/clock";

export class Deadline {
	private readonly atMs: number;

	constructor(
		private readonly clock: Clock,
		durationMs: number,
	) {
		this.atMs = clock.monotonicNow() + durationMs;
	}

	get remainingMs(): number {
		return Math.max(0, this.atMs - this.clock.monotonicNow());
	}

	get passed(): boolean {
		return this.remainingMs === 0;
	}

	onExpiry(wake: () => void): CancelTimer {
		return this.clock.after(this.remainingMs, wake);
	}
}
