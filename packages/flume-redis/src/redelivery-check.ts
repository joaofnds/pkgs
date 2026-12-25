import { Clock } from "@joaofnds/flume";
import { Deadline } from "@joaofnds/flume/adapter";

export const REDELIVERY_CHECK_PERIOD_MS = 1_000;

export class RedeliveryCheck {
	private rest: Deadline;

	constructor(private readonly clock: Clock) {
		this.rest = new Deadline(clock, 0);
	}

	get dueInMs(): number {
		return Math.ceil(this.rest.remainingMs);
	}

	checked(): void {
		this.rest = new Deadline(this.clock, REDELIVERY_CHECK_PERIOD_MS);
	}
}
