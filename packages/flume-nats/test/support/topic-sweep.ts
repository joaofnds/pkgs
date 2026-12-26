import { Topic } from "@joaofnds/flume";
import { SHORTEST_PERIOD_SHARE, TopicSweep } from "@joaofnds/flume/adapter";

import { LIVE_INTENT_PERIODS } from "../../src/sweep-timing";

export const PERIOD_MS = 60_000;
export const SHORT_PERIOD_MS = 200;
export const RECENT_FINISH_MS = SHORTEST_PERIOD_SHARE * SHORT_PERIOD_MS;
export const LIVE_INTENT_MS = LIVE_INTENT_PERIODS * SHORT_PERIOD_MS;

export function topicSweep(
	topic: Topic,
	cutoffServerMs: number,
	settings: Partial<TopicSweep> = {},
): TopicSweep {
	return {
		topic,
		strategy: "window",
		cutoffServerMs,
		periodMs: PERIOD_MS,
		signal: new AbortController().signal,
		counted: () => {},
		parkings: [],
		expired: () => {},
		...settings,
	};
}
