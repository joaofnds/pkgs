import { FailureObservation } from "./probe";

export function observeFailure(error: unknown): FailureObservation {
	if (error instanceof Error) {
		const { name, message } = error;
		return Object.freeze({
			name: typeof name === "string" ? name : "Error",
			message: typeof message === "string" ? message : "",
		});
	}

	if (error !== null && typeof error === "object") {
		const name = Object.getOwnPropertyDescriptor(error, "name")?.value;
		const message = Object.getOwnPropertyDescriptor(error, "message")?.value;
		if (typeof name === "string" && typeof message === "string")
			return Object.freeze({ name, message });
	}
	const message =
		error !== null && (typeof error === "object" || typeof error === "function")
			? "Non-Error object thrown"
			: String(error);
	return Object.freeze({ name: "ThrownValue", message });
}
