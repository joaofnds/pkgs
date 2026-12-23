import { Topic, TopicSweep } from "@joaofnds/flume";

export const PERIOD_MS = 60_000;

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
