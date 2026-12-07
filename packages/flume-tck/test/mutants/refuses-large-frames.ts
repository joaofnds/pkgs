import {
	Broker,
	Bytes,
	EventId,
	PublishRejectedError,
	Topic,
} from "@joaofnds/flume";
import { MAX_PAYLOAD_BYTES } from "@joaofnds/flume/testing";
import { BrokerDecorator } from "../../src/broker-decorator";

/** Refuses every frame longer than the payload bound, so a frame carrying a payload at the bound never reaches the topic. */
export class RefusesLargeFrames extends BrokerDecorator {
	constructor(inner: Broker) {
		super(inner);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		if (body.byteLength > MAX_PAYLOAD_BYTES)
			throw new PublishRejectedError("frame-too-large", eventId);

		await this.inner.publish(topic, body, eventId);
	}
}
