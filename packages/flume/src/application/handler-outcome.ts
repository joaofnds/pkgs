import { ProcessingTiming } from "../ports/processing-timing";

export interface HandlerFailure {
	readonly status: "permanent" | "failed";
	readonly cause: unknown;
}

export type HandlerEnding = { readonly status: "returned" } | HandlerFailure;

export interface HandlerCut {
	readonly status: "cut";
	readonly cause: unknown;
	readonly handling: Promise<HandlerEnding>;
}

export interface UnhandledEvent {
	readonly status: "not-admitted" | "undecodable";
	readonly cause: unknown;
}

export interface HandledEvent {
	readonly status: "handled";
	readonly timing: ProcessingTiming;
}

export type HandlerOutcome =
	HandledEvent | UnhandledEvent | HandlerCut | HandlerFailure;
