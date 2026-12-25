import { FailureObservation } from "./failure-observation";

export function observeFailure(error: unknown): FailureObservation {
	if (Error.isError(error)) return observeError(error);

	if (typeof error === "object" && error !== null) {
		return thrownValue("Non-Error object thrown");
	}

	return thrownValue(String(error));
}

function observeError(error: Error): FailureObservation {
	try {
		const stack = error.stack;

		return Object.freeze({
			name: String(error.name),
			message: messageOf(error),
			...(typeof stack === "string" ? { stack } : {}),
		});
	} catch {
		return thrownValue("Unreadable Error thrown");
	}
}

function messageOf(error: Error): string {
	if (error.message !== "" || !(error instanceof AggregateError)) {
		return String(error.message);
	}

	return error.errors.map((cause) => observeFailure(cause).message).join(", ");
}

function thrownValue(message: string): FailureObservation {
	return Object.freeze({ name: "ThrownValue", message });
}
