import { Clock } from "@joaofnds/flume";

export const REDELIVERY_CHECK_PERIOD_MS = 1_000;

/** Asking for redeliveries takes three round trips, so while new entries keep arriving a consumer asks once a second. */
export class RedeliveryCheck {
	private lastAtMs = Number.NEGATIVE_INFINITY;

	constructor(private readonly clock: Clock) {}

	get dueInMs(): number {
		const elapsedMs = this.clock.monotonicNow() - this.lastAtMs;
		return Math.max(0, Math.ceil(REDELIVERY_CHECK_PERIOD_MS - elapsedMs));
	}

	checked(): void {
		this.lastAtMs = this.clock.monotonicNow();
	}
}
