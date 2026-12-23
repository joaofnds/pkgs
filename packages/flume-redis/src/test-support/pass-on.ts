import { FakeClock } from "@joaofnds/flume/testing";
import { nextTurn } from "./next-turn";

/** Moves the clock on by `ms`, and lets everything its timers started run. */
export async function passOn(clock: FakeClock, ms: number): Promise<void> {
	clock.advance(ms);
	await nextTurn();
}
