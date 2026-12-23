import { FakeClock } from "@joaofnds/flume/testing";
import { MEMORY_READ_INTERVAL_MS } from "../redis-memory-guard";

const MICROTASKS_A_READ_TAKES = 10;

/** Moves the clock on to the guard's next read and lets the guard take its answer. */
export async function nextMemoryRead(clock: FakeClock): Promise<void> {
	clock.advance(MEMORY_READ_INTERVAL_MS);

	for (let turn = 0; turn < MICROTASKS_A_READ_TAKES; turn += 1)
		await Promise.resolve();
}
