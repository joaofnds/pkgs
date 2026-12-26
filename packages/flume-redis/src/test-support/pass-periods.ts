import { FakeClock } from "@joaofnds/flume/testing";

import { CHECK_INTERVAL_MS } from "../redis-liveness";
import { passOn } from "./pass-on";

export async function passPeriods(
	clock: FakeClock,
	periods: number,
): Promise<void> {
	for (let period = 0; period < periods; period += 1) {
		await passOn(clock, CHECK_INTERVAL_MS);
	}
}
