import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { isIntegerWithin } from "../domain/is-integer-within";
import { MAX_TIMER_DELAY_MS } from "../ports/clock";

export function requireTimerDelay(field: string, ms: number): void {
	if (!isIntegerWithin(ms, 1, MAX_TIMER_DELAY_MS)) {
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_TIMER_DELAY_MS} ms`,
		});
	}
}
