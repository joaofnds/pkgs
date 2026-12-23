import { ProcessingTiming } from "../ports/processing-timing";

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
