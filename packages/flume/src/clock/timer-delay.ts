import { MAX_TIMER_DELAY_MS } from "../ports/clock";
import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";

export function wholeTimerDelay(delayMs: number): number {
	if (!(delayMs >= 0 && delayMs <= MAX_TIMER_DELAY_MS)) {
		throw new InvalidTimerDelayError({
			delayMs,
			maximumMs: MAX_TIMER_DELAY_MS,
		});
	}

	return Math.ceil(delayMs);
}
