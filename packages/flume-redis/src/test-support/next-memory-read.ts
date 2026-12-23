import { FakeClock } from "@joaofnds/flume/testing";
import { nextTurn } from "@joaofnds/flume-test-support";

const SECOND_MS = 1_000;

export async function nextMemoryRead(clock: FakeClock): Promise<void> {
	clock.advance(SECOND_MS);
	await nextTurn();
}
