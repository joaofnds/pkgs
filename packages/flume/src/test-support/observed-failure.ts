import { expect } from "bun:test";
import { FailureObservation } from "../ports/failure-observation";

export function observedFailure({
	name,
	message,
}: Omit<FailureObservation, "stack">): FailureObservation {
	return { name, message, stack: expect.any(String) };
}
