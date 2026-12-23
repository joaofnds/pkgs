import { FakeClock } from "@joaofnds/flume/testing";
import { nextTurn } from "@joaofnds/flume-test-support";

export async function passOn(clock: FakeClock, ms: number): Promise<void> {
	clock.advance(ms);
	await nextTurn();
}
