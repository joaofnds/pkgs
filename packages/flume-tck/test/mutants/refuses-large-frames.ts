import { Bytes, EventId, PublishRejectedError, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";
import { MAX_PAYLOAD_BYTES } from "@joaofnds/flume/adapter/testing";

export class RefusesLargeFrames extends BrokerDecorator {
	constructor(inner: Broker) {
		super(inner);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		if (body.byteLength > MAX_PAYLOAD_BYTES) {
			throw new PublishRejectedError("frame-too-large", { topic, eventId });
		}

		await this.inner.publish(topic, body, eventId);
	}
}
