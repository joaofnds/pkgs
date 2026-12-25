import { Topic } from "@joaofnds/flume";
import { TopicSweep } from "@joaofnds/flume/adapter";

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
