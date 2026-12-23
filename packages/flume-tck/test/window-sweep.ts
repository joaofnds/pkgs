import { Topic, TopicSweep } from "@joaofnds/flume";

export function windowSweep(
	topic: Topic,
	signal = new AbortController().signal,
): TopicSweep {
	return {
		topic,
		strategy: "window",
		cutoffServerMs: 0,
		periodMs: 1_000,
		signal,
		counted: () => {},
		parkings: [],
		expired: () => {},
	};
}
