import { CausedError } from "../ports/caused-error";

export type DeadlineOperation =
	| "start"
	| "declare"
	| "retire"
	| "stop"
	| "handler"
	| "parked"
	| "redrive"
	| "loss-check";

export class DeadlineExceededError extends CausedError {
	readonly operation: DeadlineOperation;
	readonly deadlineMs: number;

	constructor(props: {
		readonly operation: DeadlineOperation;
		readonly deadlineMs: number;
		readonly cause?: unknown;
	}) {
		super(
			`${props.operation} did not finish within ${props.deadlineMs} ms`,
			props.cause,
		);
		this.name = "DeadlineExceededError";
		this.operation = props.operation;
		this.deadlineMs = props.deadlineMs;
	}

	causedBy(cause: unknown): DeadlineExceededError {
		return new DeadlineExceededError({
			operation: this.operation,
			deadlineMs: this.deadlineMs,
			cause,
		});
	}
}
