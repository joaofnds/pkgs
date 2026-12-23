import { describe, it } from "bun:test";
import { SystemClock } from "./system-clock";

describe(SystemClock, () => {
	it("wakes after a delay of part of a millisecond, as the time left to a deadline on this clock is", async () => {
		const clock = new SystemClock();

		await new Promise<void>((resolve) => clock.after(0.5, resolve));
	});
});
