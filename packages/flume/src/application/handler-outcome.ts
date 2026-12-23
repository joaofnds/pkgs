import { ProcessingTiming } from "../ports/processing-timing";

/**
 * Why an event was not handled. `not-admitted` never reached its handler, since
 * the subscription had stopped, and `undecodable` neither, since its payload
 * does not decode. `cut` ran out of its worker's stop deadline. `permanent`
 * failed in a way its handler says a retry cannot mend, and `failed` in any
 * other.
 */
export interface UnhandledEvent {
	readonly status:
		"not-admitted" | "undecodable" | "cut" | "permanent" | "failed";
	readonly cause: unknown;
}

export interface HandledEvent {
	readonly status: "handled";
	readonly timing: ProcessingTiming;
}

export type HandlerOutcome = HandledEvent | UnhandledEvent;
