import { Clock } from "@joaofnds/flume";
import { PullBackoff } from "./pull-backoff";

const REST_AFTER_EMPTY_MS = 1_000;

export type PullEnd = "delivered" | "empty" | "failed";

export class RedriveLooks {
	private dueAtMs = Number.NEGATIVE_INFINITY;

	constructor(
		private readonly clock: Clock,
		private readonly backoff: PullBackoff,
	) {}

	get due(): boolean {
		return this.clock.monotonicNow() >= this.dueAtMs;
	}

	ended(end: PullEnd): void {
		this.dueAtMs = this.clock.monotonicNow() + this.restMsAfter(end);
	}

	private restMsAfter(end: PullEnd): number {
		if (end === "failed") return this.backoff.failed();

		this.backoff.succeeded();

		return end === "empty" ? REST_AFTER_EMPTY_MS : 0;
	}
}
