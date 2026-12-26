import { Clock } from "@joaofnds/flume";
import { elapsed } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

const STEP_MS = 10;

/** Moves a fake clock on as real time passes, so work that waits on both can end. */
export class PassingTime implements Disposable {
	private ended = false;

	constructor(
		private readonly fakeClock: FakeClock,
		private readonly realClock: Clock,
	) {
		void this.pass();
	}

	[Symbol.dispose](): void {
		this.ended = true;
	}

	private async pass(): Promise<void> {
		while (!this.ended) {
			await elapsed(STEP_MS, this.realClock);
			this.fakeClock.advance(STEP_MS);
		}
	}
}
