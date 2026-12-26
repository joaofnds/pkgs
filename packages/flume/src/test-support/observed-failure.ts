import { expect } from "bun:test";

import { FailureObservation } from "../ports/failure-observation";

export function observedFailure({
	name,
	message,
}: Pick<FailureObservation, "name" | "message">): FailureObservation {
	return { name, message, stack: expect.any(String) };
}
