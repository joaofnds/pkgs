import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "@joaofnds/flume-test-support";

export class PublishesUnderFreshIds extends BrokerDecorator {
	private published = 0;

	override publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		this.published += 1;
		return this.inner.publish(
			topic,
			body,
			new EventId({
				producer: eventId.producer,
				value: `${eventId.value}-${this.published}`,
			}),
		);
	}
}
