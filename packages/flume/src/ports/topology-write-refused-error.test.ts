import { describe, expect, it } from "bun:test";

import { TopologyWriteRefusedError } from "./topology-write-refused-error";

describe(TopologyWriteRefusedError, () => {
	it.each([
		{
			reason: "memory",
			message:
				"topology write refused (memory): the server is close to its memory limit",
		},
		{
			reason: "permission",
			message:
				"topology write refused (permission): the credentials do not allow it",
		},
		{
			reason: "unavailable",
			message:
				"topology write refused (unavailable): the server cannot store it right now",
		},
	] as const)(
		"says what $reason means in its message",
		({ reason, message }) => {
			expect(new TopologyWriteRefusedError(reason).message).toBe(message);
		},
	);
});
