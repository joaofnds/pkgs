import { TopicDeclaration } from "../adapter";
import { Retention, Topic } from "../index";

export function agedTopic(topic: Topic, maxAgeMs: number): TopicDeclaration {
	return new TopicDeclaration({
		topic,
		owner: "billing",
		retention: Retention.untilAcknowledged({ maxAgeMs }),
	});
}
