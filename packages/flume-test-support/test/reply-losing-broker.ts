import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { ForwardingBroker } from "./forwarding-broker";

export class ReplyLosingBroker extends ForwardingBroker {
	constructor(
		inner: FakeBroker,
		private readonly lostReply: Error,
	) {
		super(inner);
	}

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		await this.inner.publish(topic, body, eventId);
		throw this.lostReply;
	}
}
