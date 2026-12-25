import { SHORTEST_PERIOD_SHARE } from "@joaofnds/flume/adapter";
import { sweepPeriodMs } from "@joaofnds/flume/adapter/testing";

export function shortestSweepDelayMs(maxAgeMs: number): number {
	return SHORTEST_PERIOD_SHARE * sweepPeriodMs(maxAgeMs);
}
