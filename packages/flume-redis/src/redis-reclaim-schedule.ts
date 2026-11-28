import type { RetryDelayTime } from "@joaofnds/flume";
import type { ReclaimOptions } from "./options";

export class RedisReclaimSchedule {
	private nextReclaimAt = -Infinity;
	private freshDue = false;

	constructor(
		private readonly timing: Pick<ReclaimOptions, "interval" | "staggerMs">,
		private readonly time: RetryDelayTime = {
			now: () => performance.now(),
			random: Math.random,
		},
	) {}

	/** Decide one turn after the reader has reserved capacity. */
	reclaimNext(): boolean {
		const now = this.time.now();
		if (this.freshDue || now < this.nextReclaimAt) {
			this.freshDue = false;
			return false;
		}
		this.freshDue = true;
		const stagger = Math.floor(
			this.time.random() * ((this.timing.staggerMs ?? 0) + 1),
		);
		this.nextReclaimAt = now + this.timing.interval + stagger;
		return true;
	}

	blockMs(limit: number): number {
		// Redis BLOCK 0 waits indefinitely, including on an overdue fresh turn.
		const untilSweep = Math.max(
			1,
			Math.floor(this.nextReclaimAt - this.time.now()),
		);
		return Math.min(limit, untilSweep);
	}
}
