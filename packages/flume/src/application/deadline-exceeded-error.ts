export type DeadlineOperation =
	| "start"
	| "declare"
	| "retire"
	| "stop"
	| "handler"
	| "parked"
	| "redrive"
	| "loss-check";

export class DeadlineExceededError extends Error {
	readonly operation: DeadlineOperation;
	readonly deadlineMs: number;

	constructor(props: {
		readonly operation: DeadlineOperation;
		readonly deadlineMs: number;
	}) {
		super(`${props.operation} did not finish within ${props.deadlineMs} ms`);
		this.name = "DeadlineExceededError";
		this.operation = props.operation;
		this.deadlineMs = props.deadlineMs;
	}
}
