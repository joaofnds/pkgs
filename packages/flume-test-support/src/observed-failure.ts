import { expect } from "bun:test";
import { FailureObservation } from "@joaofnds/flume";

export function observedFailure({
	name,
	message,
}: Omit<FailureObservation, "stack">): FailureObservation {
	return { name, message, stack: expect.any(String) };
}
