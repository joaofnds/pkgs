import { Clock, Random } from "@joaofnds/flume";
import { Deadline, reconnectDelayMs } from "@joaofnds/flume/adapter";

export const LASTING_MS = 10_000;

export class RedialDelay {
	private earlyPeriod: Deadline;
	private lostEarly = 0;

	constructor(
		private readonly clock: Clock,
		private readonly random: Random,
	) {
		this.earlyPeriod = new Deadline(clock, LASTING_MS);
	}

	opened(): void {
		this.earlyPeriod = new Deadline(this.clock, LASTING_MS);
	}

	afterLoss(): number {
		if (this.earlyPeriod.passed) this.lostEarly = 0;

		const earlier = this.lostEarly;

		this.lostEarly += 1;

		return earlier === 0 ? 0 : reconnectDelayMs(this.random, earlier - 1);
	}
}
