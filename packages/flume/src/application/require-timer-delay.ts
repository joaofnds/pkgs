import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { MAX_TIMER_DELAY_MS } from "../ports/clock";

export function requireTimerDelay(field: string, ms: number): void {
	if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMER_DELAY_MS)
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_TIMER_DELAY_MS} ms`,
		});
}
