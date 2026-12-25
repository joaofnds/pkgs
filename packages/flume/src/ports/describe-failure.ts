import { observeFailure } from "./observe-failure";

export function describeFailure(error: unknown): string {
	const failure = observeFailure(error);

	return `${failure.name}: ${failure.message}`;
}
