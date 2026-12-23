import { observeFailure } from "./observe-failure";

/** An error whose message names what caused it, where something did. */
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
