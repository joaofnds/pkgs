import { CancelTimer, Clock } from "../ports/clock";

export class Deadline {
	private readonly startedAtMs: number;

	constructor(
		private readonly clock: Clock,
		private readonly durationMs: number,
	) {
		this.startedAtMs = clock.monotonicNow();
	}

	get remainingMs(): number {
		const elapsedMs = this.clock.monotonicNow() - this.startedAtMs;
		return Math.max(0, this.durationMs - elapsedMs);
	}

	get passed(): boolean {
		return this.remainingMs === 0;
	}

	onExpiry(wake: () => void): CancelTimer {
		return this.clock.after(this.remainingMs, wake);
	}
}
