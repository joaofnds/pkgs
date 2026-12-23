import { Broker, EventId, Topic } from "@joaofnds/flume";

export function publishNamed(
	broker: Broker,
	topic: Topic,
	eventId: EventId,
): Promise<void> {
	return broker.publish(
		topic,
		new TextEncoder().encode(eventId.value),
		eventId,
	);
}
