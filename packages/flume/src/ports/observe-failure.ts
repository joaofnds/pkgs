import { FailureObservation } from "./failure-observation";

const OBSERVED_CAUSES = 4;

export function observeFailure(error: unknown): FailureObservation {
	return observe(error, OBSERVED_CAUSES);
}

function observe(error: unknown, causesLeft: number): FailureObservation {
	if (Error.isError(error)) return observeError(error, causesLeft);

	if (typeof error === "object" && error !== null) {
		return thrownValue("Non-Error object thrown");
	}

	return thrownValue(String(error));
}

function observeError(error: Error, causesLeft: number): FailureObservation {
	try {
		const { stack, cause } = error;
		const observesCause = cause !== undefined && causesLeft > 0;

		return Object.freeze({
			name: String(error.name),
			message: messageOf(error),
			...(typeof stack === "string" ? { stack } : {}),
			...(observesCause ? { cause: observe(cause, causesLeft - 1) } : {}),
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
