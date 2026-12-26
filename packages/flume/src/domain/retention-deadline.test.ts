import { describe, expect, it } from "bun:test";

import { expiresBeforeRetry } from "./retention-deadline";

describe(expiresBeforeRetry, () => {
	it.each([
		{ remainingMs: 5_999, retryDelayMs: 1_000, leaseMs: 5_000 },
		{ remainingMs: -1, retryDelayMs: 0, leaseMs: 5_000 },
	])(
		"has no room in $remainingMs ms for a retry in $retryDelayMs ms and its lease of $leaseMs ms",
		(delivery) => {
			expect(expiresBeforeRetry(delivery)).toBe(true);
		},
	);

	it.each([
		{ remainingMs: 6_000, retryDelayMs: 1_000, leaseMs: 5_000 },
		{ remainingMs: 59_000, retryDelayMs: 1_000, leaseMs: 5_000 },
	])(
		"has room in $remainingMs ms for a retry in $retryDelayMs ms and its lease of $leaseMs ms",
		(delivery) => {
			expect(expiresBeforeRetry(delivery)).toBe(false);
		},
	);
});
