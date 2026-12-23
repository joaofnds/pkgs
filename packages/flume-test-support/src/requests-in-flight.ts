import { Clock } from "@joaofnds/flume";
import { pollUntil } from "./poll-until";

/** How many of an instance's requests of each kind wait on the broker's answer now. */
export interface RequestsInFlight {
	readonly emits: number;
	readonly acknowledgements: number;
}

/** How many requests of each kind a fault must catch for the run to have been under load. */
export const REQUESTS_CAUGHT = 3;
export const CAUGHT_WITHIN_MS = 10_000;

/** Waits until several emits and several acknowledgements wait on an answer, which a fault does once it has stopped the answers and before it breaks the connections. */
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
