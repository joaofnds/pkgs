import { SHORTEST_PERIOD_SHARE } from "@joaofnds/flume/adapter";

export const LIVE_INTENT_PERIODS = 2;

export interface SweepTime {
	readonly nowMs: number;
	readonly periodMs: number;
}

export function intentMayStillRun(
	writtenAtMs: number,
	{ nowMs, periodMs }: SweepTime,
): boolean {
	return writtenAtMs >= nowMs - LIVE_INTENT_PERIODS * periodMs;
}

export function finishedRecently(
	sweptAtMs: number,
	{ nowMs, periodMs }: SweepTime,
): boolean {
	return sweptAtMs > nowMs - SHORTEST_PERIOD_SHARE * periodMs;
}
