import { Retention, Topic, TopicDeclaration } from "../index";

export function ordersCreatedDeclaration(props: {
	maxAgeMs: number;
	deduplicationWindowMs?: number;
}): TopicDeclaration {
	return new TopicDeclaration({
		topic: new Topic("orders.created"),
		owner: "billing",
		retention: Retention.untilAcknowledged({ maxAgeMs: props.maxAgeMs }),
		deduplicationWindowMs: props.deduplicationWindowMs,
	});
}
