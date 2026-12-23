import { setImmediate } from "node:timers/promises";
import { FakeClock } from "@joaofnds/flume/testing";

const STEP_MS = 5;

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
