import { describe, expect, it } from "bun:test";
import { SystemClock } from "./system-clock";

describe(SystemClock, () => {
	it("wakes after a delay of part of a millisecond, as the time left to a deadline on this clock is", async () => {
		const clock = new SystemClock();

		await new Promise<void>((resolve) => clock.after(0.5, resolve));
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
});
