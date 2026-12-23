import { observeFailure } from "./observe-failure";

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

	const failure = observeFailure(cause);

	return `${message} (${failure.name}: ${failure.message})`;
}
