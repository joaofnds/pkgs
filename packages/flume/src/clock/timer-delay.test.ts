import { describe, expect, it } from "bun:test";

import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";
import { anError } from "../test-support/an-error";
import { wholeTimerDelay } from "./timer-delay";

describe(wholeTimerDelay, () => {
	it.each([0, 1, 2_147_483_647])("keeps a delay of %p ms", (delayMs) => {
		expect(wholeTimerDelay(delayMs)).toBe(delayMs);
	});

	it("rounds a fraction of a millisecond up", () => {
		expect(wholeTimerDelay(1.2)).toBe(2);
	});

	describe("when no timer can hold the delay", () => {
		it.each([
			["a negative delay", -1],
			["a delay that is no number", Number.NaN],
			["an infinite delay", Number.POSITIVE_INFINITY],
			["a delay past the timer limit", 2_147_483_647.5],
		])("refuses %s", (_, delayMs) => {
			expect(() => wholeTimerDelay(delayMs)).toThrow(
				anError(InvalidTimerDelayError, {
					delayMs,
					maximumMs: 2_147_483_647,
				}),
			);
		});
	});
});
