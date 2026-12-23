import { FakeClock } from "@joaofnds/flume/testing";
import { nextTurn } from "@joaofnds/flume-test-support";

export async function sentAgainAfter(
	delayMs: number,
	clock: FakeClock,
): Promise<void> {
	await nextTurn();
	clock.advance(delayMs - 1);
	await nextTurn();
	clock.advance(1);
	await nextTurn();
}
