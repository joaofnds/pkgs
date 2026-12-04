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
		const remainingMs = Math.ceil(this.at - this.clock.monotonicNow());

		return this.clock.after(Math.max(0, remainingMs), wake);
	}
}
