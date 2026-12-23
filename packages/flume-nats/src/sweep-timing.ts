import { SHORTEST_SWEEP_SHARE } from "@joaofnds/flume";

/** An intent no older than this many periods may belong to a sweep that is still running. */
const LIVE_INTENT_PERIODS = 2;

/** Server time when a sweep reads the topic's record, and the sweep's period. */
export interface SweepClock {
	readonly nowMs: number;
	readonly periodMs: number;
}

/** Whether the sweep that wrote an intent at `writtenAtMs` may still be running, which leaves its purges to it. */
export function intentMayStillRun(
	writtenAtMs: number,
	{ nowMs, periodMs }: SweepClock,
): boolean {
	return writtenAtMs >= nowMs - LIVE_INTENT_PERIODS * periodMs;
}

/** Whether a sweep that finished at `sweptAtMs` finished recently enough to end this one, so a topic is swept about once a period however many instances use it. */
export function finishedRecently(
	sweptAtMs: number,
	{ nowMs, periodMs }: SweepClock,
): boolean {
	return sweptAtMs > nowMs - SHORTEST_SWEEP_SHARE * periodMs;
}
