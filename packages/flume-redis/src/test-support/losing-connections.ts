import { FakeClock } from "@joaofnds/flume/testing";

import { RedialDelay } from "../redial-delay";

export class LosingConnections {
	constructor(
		private readonly delay: RedialDelay,
		private readonly clock: FakeClock,
	) {}

	delayAfterOneOf(lastedMs: number): number {
		this.delay.opened();
		this.clock.advance(lastedMs);

		return this.delay.afterLoss();
	}
}
