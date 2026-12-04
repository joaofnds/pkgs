export class DeadlineExceededError extends Error {
	readonly operation: string;
	readonly deadlineMs: number;

	constructor(props: { operation: string; deadlineMs: number }) {
		super(`${props.operation} did not finish within ${props.deadlineMs} ms`);
		this.name = "DeadlineExceededError";
		this.operation = props.operation;
		this.deadlineMs = props.deadlineMs;
	}
}
