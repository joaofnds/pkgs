import { InvalidFlumeConfigurationError } from "../domain/invalid-flume-configuration-error";
import { isIntegerWithin } from "../domain/is-integer-within";
import { refuseUnsupportedOptions } from "../domain/refuse-unsupported-options";
import { UnlistedPositionError } from "../ports/unlisted-position-error";
import { CallBounds, parseCallBounds } from "./call-bounds";

export const MAX_PARKED_LIMIT = 100;

export interface ParkedOptions extends CallBounds {
	readonly limit: number;
	readonly after?: string;
}

export type ParkingOperation = "parked" | "redrive";

export function parseParkedOptions(
	operation: ParkingOperation,
	{ limit, after, signal, deadlineMs, ...unsupported }: ParkedOptions,
) {
	refuseUnsupportedOptions(unsupported, operation);
	requireParkedLimit(`${operation}.limit`, limit);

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

function requireParkedLimit(field: string, limit: number): void {
	if (!isIntegerWithin(limit, 1, MAX_PARKED_LIMIT)) {
		throw new InvalidFlumeConfigurationError({
			field,
			requirement: `an integer from 1 through ${MAX_PARKED_LIMIT}`,
		});
	}
}
