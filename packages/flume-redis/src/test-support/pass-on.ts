import { FakeClock } from "@joaofnds/flume/testing";
import { nextTurn } from "./next-turn";

export async function passOn(clock: FakeClock, ms: number): Promise<void> {
	clock.advance(ms);
	await nextTurn();
}
