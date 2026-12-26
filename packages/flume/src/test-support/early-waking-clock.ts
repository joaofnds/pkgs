import { CancelTimer } from "../ports/clock";
import { FakeClock } from "../testing/fake-clock";

const EARLY_MS = 1;

/** Wakes each timer a millisecond early, as Node can. */
export class EarlyWakingClock extends FakeClock {
	override after(delayMs: number, wake: () => void): CancelTimer {
		return super.after(Math.max(0, delayMs - EARLY_MS), wake);
	}
}
