import { describeFailure } from "./describe-failure";

export class CausedError extends Error {
	constructor(message: string, cause?: unknown) {
		super(
			messageNaming(message, cause),
			cause === undefined ? undefined : { cause },
		);
	}
}

function messageNaming(message: string, cause: unknown): string {
	if (cause === undefined) return message;

	return `${message} (${describeFailure(cause)})`;
}
