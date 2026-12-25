import { Clock } from "@joaofnds/flume";
import { Deadline } from "@joaofnds/flume/adapter";
import { PullBackoff } from "./pull-backoff";

const REST_AFTER_EMPTY_MS = 1_000;

export type PullEnd = "delivered" | "empty" | "failed";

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

	ended(end: PullEnd): void {
		this.rest = new Deadline(this.clock, this.restMsAfter(end));
	}

	private restMsAfter(end: PullEnd): number {
		if (end === "failed") return this.backoff.failed();

		this.backoff.succeeded();

		return end === "empty" ? REST_AFTER_EMPTY_MS : 0;
	}
}
