import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export class DropsRepeatedIds extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly seen: Set<string>,
		private readonly keyOf: (eventId: EventId) => string,
	) {
		super(inner);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		const key = `${topic.name}|${this.keyOf(eventId)}`;
		if (this.seen.has(key)) return;

		this.seen.add(key);
		await this.inner.publish(topic, body, eventId);
	}
}
