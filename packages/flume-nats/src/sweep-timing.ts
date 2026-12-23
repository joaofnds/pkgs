import { SHORTEST_PERIOD_SHARE } from "@joaofnds/flume";

/** An intent no older than this many periods may belong to a sweep that is still running. */
const LIVE_INTENT_PERIODS = 2;

export interface SweepClock {
	readonly nowMs: number;
	readonly periodMs: number;
}

export function intentMayStillRun(
	writtenAtMs: number,
	{ nowMs, periodMs }: SweepClock,
): boolean {
	return writtenAtMs >= nowMs - LIVE_INTENT_PERIODS * periodMs;
}

export function finishedRecently(
	sweptAtMs: number,
	{ nowMs, periodMs }: SweepClock,
): boolean {
	return sweptAtMs > nowMs - SHORTEST_PERIOD_SHARE * periodMs;
}
