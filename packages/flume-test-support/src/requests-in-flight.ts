import { Clock } from "@joaofnds/flume";

import { pollUntil } from "./poll-until";

export interface RequestsInFlight {
	readonly emits: number;
	readonly acknowledgements: number;
}

export const REQUESTS_CAUGHT = 3;
export const CAUGHT_WITHIN_MS = 10_000;

export function untilInFlight(
	requests: RequestsInFlight,
	clock: Clock,
): Promise<void> {
	return pollUntil(
		"emits and acknowledgements wait on the broker's answer",
		() =>
			requests.emits >= REQUESTS_CAUGHT &&
			requests.acknowledgements >= REQUESTS_CAUGHT,
		CAUGHT_WITHIN_MS,
		clock,
	);
}
