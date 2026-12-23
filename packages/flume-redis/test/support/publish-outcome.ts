import { Broker, EventId, Topic } from "@joaofnds/flume";

export function publishOutcome(
	broker: Broker,
	topic: Topic,
	eventId: EventId,
): Promise<unknown> {
	return broker
		.publish(topic, new TextEncoder().encode(eventId.value), eventId)
		.then(
			() => "published",
			(error: unknown) => error,
		);
}
