import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { isIntegerWithin } from "../domain/is-integer-within";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { UnlistedPositionError } from "../ports/unlisted-position-error";
import { CallBounds, parseCallBounds } from "./call-bounds";

export const MAX_PARKED_LIMIT = 100;

export interface ParkedOptions extends CallBounds {
	/** How many parked messages one call looks at, 100 at most. */
	readonly limit: number;
	/** The `position` of the last message you saw, to go on behind it. */
	readonly after?: string;
}

export type ParkingOperation = "parked" | "redrive";

export function parseParkedOptions(
	operation: ParkingOperation,
	options: Partial<ParkedOptions> = {},
) {
	const { limit, after, signal, deadlineMs, ...unsupported } = options;

	refuseUnsupportedOptions(unsupported, operation);

	if (!isIntegerWithin(limit, 1, MAX_PARKED_LIMIT)) {
		throw new InvalidFlumeConfigurationError({
			field: `${operation}.limit`,
			requirement: `an integer from 1 through ${MAX_PARKED_LIMIT}`,
		});
	}

	const bounds = parseCallBounds(operation, { signal, deadlineMs });

	return { ...bounds, page: { limit, after } };
}

export function parkingRefusal(
	operation: ParkingOperation,
	cause: unknown,
): unknown {
	if (!(cause instanceof UnlistedPositionError)) return cause;

	return new InvalidFlumeConfigurationError({
		field: `${operation}.after`,
		requirement: "a position a listing returned",
	});
}
