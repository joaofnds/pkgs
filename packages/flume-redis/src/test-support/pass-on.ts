import { nextTurn } from "@joaofnds/flume-test-support";
import { FakeClock } from "@joaofnds/flume/testing";

export async function passOn(clock: FakeClock, ms: number): Promise<void> {
	clock.advance(ms);
	await nextTurn();
}
