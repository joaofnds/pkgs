import { describe, expect, it } from "bun:test";

import { TopologyReadRefusedError } from "./topology-read-refused-error";

describe(TopologyReadRefusedError, () => {
	it.each([
		{
			reason: "disconnected",
			message:
				"topology read refused (disconnected): the connection to the server is down",
		},
		{
			reason: "permission",
			message:
				"topology read refused (permission): the credentials do not allow it",
		},
		{
			reason: "unavailable",
			message:
				"topology read refused (unavailable): the server cannot answer right now",
		},
	] as const)(
		"says what $reason means in its message",
		({ reason, message }) => {
			expect(new TopologyReadRefusedError(reason).message).toBe(message);
		},
	);
});
