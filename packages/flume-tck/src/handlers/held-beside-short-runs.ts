import { Clock, Event } from "@joaofnds/flume";
import { elapsed } from "@joaofnds/flume-test-support";

export const HELD = "held";

const SHORT_RUN_MS = 10;

export class HeldBesideShortRuns {
	private running = 0;
	private most = 0;

	constructor(
		private readonly released: Promise<void>,
		private readonly clock: Clock,
	) {}

	get mostAtOnce(): number {
		return this.most;
	}

	readonly react = async ({ payload }: Event): Promise<void> => {
		this.running += 1;
		this.most = Math.max(this.most, this.running);

		if (payload === HELD) {
			await this.released;
		} else {
			await elapsed(SHORT_RUN_MS, this.clock);
		}

		this.running -= 1;
	};
}
