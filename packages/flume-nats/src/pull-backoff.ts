import { Random } from "@joaofnds/flume";
import { ConsumerTerms, reconnectDelayMs } from "@joaofnds/flume/adapter";

export class PullBackoff {
	private failures = 0;

	constructor(
		private readonly random: Random,
		private readonly terms: Pick<ConsumerTerms, "leaseMs">,
	) {}

	failed(): number {
		return Math.min(
			this.terms.leaseMs,
			reconnectDelayMs(this.random, this.failures++),
		);
	}

	succeeded(): void {
		this.failures = 0;
	}
}
