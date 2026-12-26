import { describe, expect, it } from "bun:test";

import { InvalidTimerDelayError } from "../ports/invalid-timer-delay-error";
import { anError } from "../test-support/an-error";
import { SystemClock } from "./system-clock";

describe(SystemClock, () => {
	it("wakes after a delay of part of a millisecond", async () => {
		const woken = Promise.withResolvers<string>();

		new SystemClock().after(0.5, () => woken.resolve("woken"));

		expect(await woken.promise).toBe("woken");
	});

	it("ends a turn once the work already queued in it has run", async () => {
		const clock = new SystemClock();
		const log: string[] = [];
		const ended = clock.turnEnd().then(() => log.push("ended"));
		void Promise.resolve()
			.then(() => log.push("first step"))
			.then(() => log.push("second step"));

		await ended;

		expect(log).toEqual(["first step", "second step", "ended"]);
	});

	describe("when a delay is no number", () => {
		it("refuses it", () => {
			expect(() => new SystemClock().after(Number.NaN, () => {})).toThrow(
				anError(InvalidTimerDelayError),
			);
		});
	});
});
