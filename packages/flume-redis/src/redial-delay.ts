import { Clock, Random, reconnectDelayMs } from "@joaofnds/flume";

/** How long a connection stays open before its loss counts as a new one. */
export const LASTING_MS = 10_000;

/**
 * How long a link waits to dial again once its connection is lost: nothing at
 * first, and longer after each connection in a row that did not last. A server
 * that accepts a connection and then closes it fails no dial, so the delay
 * between failed dials alone would leave it dialled without pause.
 */
export class RedialDelay {
	private openedAtMs = 0;
	private lostEarly = 0;

	constructor(
		private readonly clock: Clock,
		private readonly random: Random,
	) {}

	opened(): void {
		this.openedAtMs = this.clock.monotonicNow();
	}

	afterLoss(): number {
		if (this.clock.monotonicNow() - this.openedAtMs >= LASTING_MS)
			this.lostEarly = 0;
		const earlier = this.lostEarly;
		this.lostEarly += 1;

		return earlier === 0 ? 0 : reconnectDelayMs(this.random, earlier - 1);
	}
}
