import { EnvelopeError } from "./envelope-error";

export class InvalidEnvelopeError extends EnvelopeError {
	constructor(
		readonly field: string,
		cause?: unknown,
	) {
		super(`invalid envelope ${field}`, { cause });
		this.name = "InvalidEnvelopeError";
	}
}
