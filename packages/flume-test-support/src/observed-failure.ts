import { expect } from "bun:test";

import { FailureObservation } from "@joaofnds/flume";

export function observedFailure({
	name,
	message,
}: Pick<FailureObservation, "name" | "message">): FailureObservation {
	return { name, message, stack: expect.any(String) };
}
