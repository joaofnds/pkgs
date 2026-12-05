import { MAX_TIMER_DELAY_MS } from "../ports/clock";
import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";

export function assertTimerDelay(delayMs: number): void {
	if (
		!Number.isSafeInteger(delayMs) ||
		delayMs < 0 ||
		delayMs > MAX_TIMER_DELAY_MS
	)
		throw new InvalidTimerDelayError({
			delayMs,
			maximumMs: MAX_TIMER_DELAY_MS,
		});
}
