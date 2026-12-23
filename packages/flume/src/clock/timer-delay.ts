import { MAX_TIMER_DELAY_MS } from "../ports/clock";
import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";

/** The whole milliseconds that cover `delayMs`, since a timer counts no parts of one and would wake early. */
export function wholeTimerDelay(delayMs: number): number {
	if (!(delayMs >= 0 && delayMs <= MAX_TIMER_DELAY_MS))
		throw new InvalidTimerDelayError({
			delayMs,
			maximumMs: MAX_TIMER_DELAY_MS,
		});

	return Math.ceil(delayMs);
}
