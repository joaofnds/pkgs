import { Retention, Topic, TopicDeclaration } from "../index";

export function limitedTopic(limits: {
	maxEntries?: number;
	maxBytes?: number;
}): TopicDeclaration {
	return new TopicDeclaration({
		topic: new Topic("orders.created"),
		owner: "billing",
		retention: Retention.window({ maxAgeMs: 3_600_000, ...limits }),
	});
}
