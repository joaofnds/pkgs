import { ProcessingTiming } from "../ports/processing-timing";
import { AttemptFailure } from "./attempt-failure";

export interface HandlerFailure {
	readonly status: "permanent" | "failed";
	readonly cause: unknown;
}

export type HandlerEnding = { readonly status: "returned" } | HandlerFailure;

export interface HandledEvent {
	readonly status: "handled";
	readonly timing: ProcessingTiming;
}

export interface CutAttempt {
	readonly status: "cut";
	readonly failure: AttemptFailure;
	readonly handling: Promise<HandlerEnding>;
}

export interface FailedAttempt {
	readonly status: "undecodable" | "permanent" | "failed";
	readonly failure: AttemptFailure;
}

export type HandlerOutcome = HandledEvent | CutAttempt | FailedAttempt;
