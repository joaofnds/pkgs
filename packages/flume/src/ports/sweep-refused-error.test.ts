import { describe, expect, it } from "bun:test";

import { SweepRefusedError } from "./sweep-refused-error";

describe(SweepRefusedError, () => {
	it.each([
		{
			refusal: { reason: "memory" },
			message:
				"sweep refused (memory): the server is close to its memory limit",
		},
		{
			refusal: {
				reason: "permission",
				steps: ["purge orders", "record gaps in orders"],
			},
			message:
				"sweep refused (permission): the credentials do not allow it to purge orders, record gaps in orders",
		},
		{
			refusal: { reason: "unavailable" },
			message:
				"sweep refused (unavailable): the server cannot remove old events right now",
		},
	] as const)(
		"says what $refusal.reason means in its message",
		({ refusal, message }) => {
			expect(new SweepRefusedError(refusal).message).toBe(message);
		},
	);
});
