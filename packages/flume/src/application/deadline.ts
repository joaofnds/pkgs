import { CancelTimer, Clock } from "../ports/clock";

export class Deadline {
	private readonly at: number;

	constructor(
		private readonly clock: Clock,
		durationMs: number,
	) {
		this.at = clock.monotonicNow() + durationMs;
	}

	onExpiry(wake: () => void): CancelTimer {
		const remainingMs = Math.max(0, this.at - this.clock.monotonicNow());

		return this.clock.after(remainingMs, wake);
	}
}
