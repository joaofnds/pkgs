import { TopicDeclaration } from "../adapter";
import { Retention, Topic } from "../index";

export function ordersCreatedDeclaration(props: {
	readonly maxAgeMs: number;
	readonly deduplicationWindowMs?: number;
}): TopicDeclaration {
	return new TopicDeclaration({
		topic: new Topic("orders.created"),
		owner: "billing",
		retention: Retention.untilAcknowledged({ maxAgeMs: props.maxAgeMs }),
		deduplicationWindowMs: props.deduplicationWindowMs,
	});
}
