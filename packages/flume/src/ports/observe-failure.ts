import { FailureObservation } from "./probe";

export function observeFailure(error: unknown): FailureObservation {
	if (typeof error !== "object" || error === null)
		return Object.freeze({ name: "ThrownValue", message: String(error) });
	if (isObservation(error))
		return Object.freeze({ name: error.name, message: error.message });
	return Object.freeze({
		name: "ThrownValue",
		message: "Non-Error object thrown",
	});
}

function isObservation(value: object): value is FailureObservation {
	return (
		"name" in value &&
		typeof value.name === "string" &&
		"message" in value &&
		typeof value.message === "string"
	);
}
