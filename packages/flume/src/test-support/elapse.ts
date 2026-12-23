import { FakeClock } from "../testing/fake-clock";
import { nextTurn } from "./event-loop-turn";

export async function elapse(clock: FakeClock, ms: number): Promise<void> {
	clock.advance(ms);

	await nextTurn();
}
