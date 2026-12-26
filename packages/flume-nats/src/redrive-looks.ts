import { Clock } from "@joaofnds/flume";
import { Deadline } from "@joaofnds/flume/adapter";

import { PullBackoff } from "./pull-backoff";

const REST_AFTER_EMPTY_MS = 1_000;

export type PullOutcome = "delivered" | "empty" | "failed";

export class RedriveLooks {
	private rest: Deadline;

	constructor(
		private readonly clock: Clock,
		private readonly backoff: PullBackoff,
	) {
		this.rest = new Deadline(clock, 0);
	}

	get due(): boolean {
		return this.rest.passed;
	}

	ended(outcome: PullOutcome): void {
		this.rest = new Deadline(this.clock, this.restMsAfter(outcome));
	}

	private restMsAfter(outcome: PullOutcome): number {
		if (outcome === "failed") return this.backoff.failed();

		this.backoff.succeeded();

		return outcome === "empty" ? REST_AFTER_EMPTY_MS : 0;
	}
}
