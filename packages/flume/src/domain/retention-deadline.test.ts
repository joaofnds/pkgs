import { describe, expect, it } from "bun:test";
import { meetsRetentionDeadline } from "./retention-deadline";

describe(meetsRetentionDeadline, () => {
	it.each([
		{ remainingMs: 5_999, retryDelayMs: 1_000, leaseMs: 5_000, meets: true },
		{ remainingMs: 6_000, retryDelayMs: 1_000, leaseMs: 5_000, meets: false },
		{ remainingMs: -1, retryDelayMs: 0, leaseMs: 5_000, meets: true },
		{ remainingMs: 59_000, retryDelayMs: 1_000, leaseMs: 5_000, meets: false },
	])(
		"$remainingMs ms left against a $retryDelayMs ms retry on a $leaseMs ms lease → $meets",
		({ remainingMs, retryDelayMs, leaseMs, meets }) => {
			expect(
				meetsRetentionDeadline({ remainingMs, retryDelayMs, leaseMs }),
			).toBe(meets);
		},
	);
});
