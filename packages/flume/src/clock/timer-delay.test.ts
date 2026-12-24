import { describe, expect, it } from "bun:test";
import { MAX_TIMER_DELAY_MS } from "../ports/clock";
import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";
import { anError } from "../test-support/an-error";
import { wholeTimerDelay } from "./timer-delay";

describe(wholeTimerDelay, () => {
	it.each([0, 1, MAX_TIMER_DELAY_MS])("keeps a delay of %p ms", (delayMs) => {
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
			["a delay past the timer limit", MAX_TIMER_DELAY_MS + 0.5],
		])("refuses %s", (_, delayMs) => {
			expect(() => wholeTimerDelay(delayMs)).toThrow(
				anError(InvalidTimerDelayError, {
					delayMs,
					maximumMs: MAX_TIMER_DELAY_MS,
				}),
			);
		});
	});
});
