import { TopicDeclaration } from "../adapter";
import { Retention, Topic } from "../index";

export function limitedTopic(limits: {
	readonly maxEntries?: number;
	readonly maxBytes?: number;
}): TopicDeclaration {
	return new TopicDeclaration({
		topic: new Topic("orders.created"),
		owner: "billing",
		retention: Retention.window({ maxAgeMs: 3_600_000, ...limits }),
	});
}
