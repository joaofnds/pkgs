import { Topic } from "../domain/topic";
import { TopicSettings } from "../domain/topology-entry";

export function windowSettings(
	maxAgeMs: number,
	topics: readonly Topic[] = [new Topic("orders")],
): ReadonlyMap<string, TopicSettings> {
	return new Map(
		topics.map((topic) => [
			topic.key(),
			{ strategy: "window", maxAgeMs, deduplicationWindowMs: 60_000 },
		]),
	);
}
