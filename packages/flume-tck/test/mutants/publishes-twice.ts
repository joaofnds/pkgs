import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "../../src/broker-decorator";

export class PublishesTwice extends BrokerDecorator {
	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		await this.inner.publish(topic, body, eventId);
		await this.inner.publish(topic, body, eventId);
	}
}
