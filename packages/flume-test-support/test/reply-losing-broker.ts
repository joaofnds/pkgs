import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";

import { BrokerDecorator } from "../src/broker-decorator";

export class ReplyLosingBroker extends BrokerDecorator {
	constructor(
		inner: FakeBroker,
		private readonly lostReply: Error,
	) {
		super(inner);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		await this.inner.publish(topic, body, eventId);
		throw this.lostReply;
	}
}
