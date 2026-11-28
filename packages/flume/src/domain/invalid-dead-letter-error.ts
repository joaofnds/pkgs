export class InvalidDeadLetterError extends Error {
	constructor(
		readonly field: string,
		cause?: unknown,
	) {
		super(`invalid dead letter ${field}`, { cause });
		this.name = "InvalidDeadLetterError";
	}
}
