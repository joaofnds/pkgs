import { describe, expect, it } from "bun:test";

import { reconnectDelayMs } from "../adapter";
import { FakeRandom } from "../testing/fake-random";

describe(reconnectDelayMs, () => {
	it.each([
		{ failedAttempts: 0, fraction: 0.5, delayMs: 125 },
		{ failedAttempts: 1, fraction: 0.5, delayMs: 250 },
		{ failedAttempts: 5, fraction: 0.5, delayMs: 4_000 },
		{ failedAttempts: 6, fraction: 0.5, delayMs: 5_000 },
		{ failedAttempts: 6, fraction: 0.99995, delayMs: 9_999 },
		{ failedAttempts: 2_000, fraction: 0.5, delayMs: 5_000 },
		{ failedAttempts: 3, fraction: 0, delayMs: 0 },
		{ failedAttempts: 3, fraction: 0.25, delayMs: 500 },
		{ failedAttempts: 0, fraction: 0.1234, delayMs: 30 },
	])(
		"waits $delayMs ms after $failedAttempts failed attempts on a random fraction of $fraction",
		({ failedAttempts, fraction, delayMs }) => {
			expect(reconnectDelayMs(new FakeRandom(fraction), failedAttempts)).toBe(
				delayMs,
			);
		},
	);
});
