import { EventId, Topic } from "@joaofnds/flume";
import { Broker } from "@joaofnds/flume/adapter";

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
