import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { isIntegerWithin } from "../domain/is-integer-within";
import { MAX_TIMER_DELAY_MS } from "../ports/clock";

const HOLDS_NOTHING = 0;

export function outageBufferHold(inputMs: number = HOLDS_NOTHING): number {
	if (!isIntegerWithin(inputMs, HOLDS_NOTHING, MAX_TIMER_DELAY_MS)) {
		throw new InvalidFlumeConfigurationError({
			field: "outageBufferMs",
			requirement: `an integer from ${HOLDS_NOTHING}, which is off, through ${MAX_TIMER_DELAY_MS} ms`,
		});
	}

	return inputMs;
}
