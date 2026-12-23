import { Retention, Topic, TopicDeclaration } from "../index";

export function agedTopic(topic: Topic, maxAgeMs: number): TopicDeclaration {
	return new TopicDeclaration({
		topic,
		owner: "billing",
		retention: Retention.untilAcknowledged({ maxAgeMs }),
	});
}
