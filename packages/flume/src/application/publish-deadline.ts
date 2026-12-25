import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { isIntegerWithin } from "../domain/is-integer-within";

const DEFAULT_PUBLISH_DEADLINE_MS = 5_000;
const MIN_PUBLISH_DEADLINE_MS = 100;
export const MAX_PUBLISH_DEADLINE_MS = 10_000;

export function publishDeadline(
	inputMs: number = DEFAULT_PUBLISH_DEADLINE_MS,
): number {
	if (
		!isIntegerWithin(inputMs, MIN_PUBLISH_DEADLINE_MS, MAX_PUBLISH_DEADLINE_MS)
	) {
		throw new InvalidFlumeConfigurationError({
			field: "publishDeadlineMs",
			requirement: `an integer from ${MIN_PUBLISH_DEADLINE_MS} through ${MAX_PUBLISH_DEADLINE_MS} ms`,
		});
	}

	return inputMs;
}
