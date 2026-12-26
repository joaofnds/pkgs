import { FakeClock } from "@joaofnds/flume/testing";

import { nextTurn } from "./next-turn";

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
		await nextTurn();
		clock.advance(STEP_MS);
	}

	return settled;
}
