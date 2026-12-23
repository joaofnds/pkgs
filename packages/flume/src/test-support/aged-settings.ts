import { defaultDeduplicationWindow } from "../domain/deduplication-window";
import { TopicSettings } from "../domain/topology-entry";

export function agedSettings(maxAgeMs: number): TopicSettings {
	return {
		strategy: "untilAcknowledged",
		maxAgeMs,
		deduplicationWindowMs: defaultDeduplicationWindow(maxAgeMs),
	};
}
