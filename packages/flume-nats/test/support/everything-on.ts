import { SystemClock, Topic, TopicSweep } from "@joaofnds/flume";

const systemClock = new SystemClock();

const HOUR_MS = 60 * 60 * 1000;

const SWEEP_PERIOD_MS = 60_000;

/** A sweep of the topic that takes every message it holds. */
export function everythingOn(topic: Topic): TopicSweep {
	return {
		topic,
		strategy: "window",
		cutoffMs: systemClock.now().getTime() + HOUR_MS,
		periodMs: SWEEP_PERIOD_MS,
		signal: new AbortController().signal,
		counted: () => {},
		parkings: [],
		expired: () => {},
	};
}
