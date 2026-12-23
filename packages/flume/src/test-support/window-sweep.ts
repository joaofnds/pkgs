import { Topic } from "../index";
import { TopicSweep } from "../ports/retention-sweep";

export function windowSweep(topic: Topic, cutoffServerMs: number): TopicSweep {
	return {
		topic,
		strategy: "window",
		cutoffServerMs,
		periodMs: 60_000,
		signal: new AbortController().signal,
		counted: () => {},
		parkings: [],
		expired: () => {},
	};
}
