export class InvalidEnvelopeError extends Error {
	constructor(
		readonly field: string,
		cause?: unknown,
	) {
		super(`invalid envelope ${field}`, { cause });
		this.name = "InvalidEnvelopeError";
	}
}
