import { SHORTEST_PERIOD_SHARE } from "@joaofnds/flume";
import { sweepPeriodMs } from "@joaofnds/flume/testing";

export function shortestSweepDelayMs(maxAgeMs: number): number {
	return SHORTEST_PERIOD_SHARE * sweepPeriodMs(maxAgeMs);
}
