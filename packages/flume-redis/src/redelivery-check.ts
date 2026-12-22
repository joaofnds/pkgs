import { Clock } from "@joaofnds/flume";

export const REDELIVERY_CHECK_PERIOD_MS = 1_000;

/**
 * When a subscription next asks for the deliveries that are not new to its
 * topic: those idle past their lease, and those redriven to it. Asking takes
 * three round trips, so while new entries keep arriving it asks once a second.
 */
export class RedeliveryCheck {
	private lastAtMs = Number.NEGATIVE_INFINITY;

	constructor(private readonly clock: Clock) {}

	get due(): boolean {
		return (
			this.clock.monotonicNow() - this.lastAtMs >= REDELIVERY_CHECK_PERIOD_MS
		);
	}

	checked(): void {
		this.lastAtMs = this.clock.monotonicNow();
	}
}
