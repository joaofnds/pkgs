import { describe, expect, it } from "bun:test";
import { expiresBeforeRetry } from "./retention-deadline";

describe(expiresBeforeRetry, () => {
	it.each([
		{ remainingMs: 5_999, retryDelayMs: 1_000, leaseMs: 5_000, expires: true },
		{ remainingMs: 6_000, retryDelayMs: 1_000, leaseMs: 5_000, expires: false },
		{ remainingMs: -1, retryDelayMs: 0, leaseMs: 5_000, expires: true },
		{
			remainingMs: 59_000,
			retryDelayMs: 1_000,
			leaseMs: 5_000,
			expires: false,
		},
	])(
		"$remainingMs ms left against a $retryDelayMs ms retry on a $leaseMs ms lease → $expires",
		({ remainingMs, retryDelayMs, leaseMs, expires }) => {
			expect(expiresBeforeRetry({ remainingMs, retryDelayMs, leaseMs })).toBe(
				expires,
			);
		},
	);
});
