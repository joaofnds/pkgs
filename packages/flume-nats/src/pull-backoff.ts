import {
	Clock,
	ConsumerTerms,
	Random,
	reconnectDelayMs,
} from "@joaofnds/flume";

export class PullBackoff {
	private failures = 0;
	private untilMs = Number.NEGATIVE_INFINITY;

	constructor(
		private readonly props: {
			readonly clock: Clock;
			readonly random: Random;
			readonly terms: Pick<ConsumerTerms, "leaseMs">;
		},
	) {}

	get waiting(): boolean {
		return this.props.clock.monotonicNow() < this.untilMs;
	}

	failed(): number {
		const { clock, random, terms } = this.props;
		const delayMs = Math.min(
			terms.leaseMs,
			reconnectDelayMs(random, this.failures++),
		);

		this.untilMs = clock.monotonicNow() + delayMs;

		return delayMs;
	}

	succeeded(): void {
		this.failures = 0;
	}
}
