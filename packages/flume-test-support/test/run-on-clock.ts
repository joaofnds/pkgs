import { setImmediate } from "node:timers/promises";
import { FakeClock } from "@joaofnds/flume/testing";

const STEP_MS = 5;

/** Settles as `work` does. Each time `work` can only wait, moves the clock on by a step, so minutes on the clock pass in milliseconds. */
export async function runOnClock<T>(
	clock: FakeClock,
	work: Promise<T>,
): Promise<T> {
	let waiting = true;
	const settled = work.finally(() => {
		waiting = false;
	});
	settled.catch(() => {});

	while (waiting) {
		await setImmediate();
		clock.advance(STEP_MS);
	}

	return settled;
}
