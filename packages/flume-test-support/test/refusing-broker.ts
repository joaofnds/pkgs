import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { BrokerDecorator } from "../src/broker-decorator";

export class RefusingBroker extends BrokerDecorator {
	constructor(
		inner: FakeBroker,
		private readonly failure: (eventId: EventId) => Error,
	) {
		super(inner);
	}

	override publish(
		_topic: Topic,
		_body: Bytes,
		eventId: EventId,
	): Promise<void> {
		return Promise.reject(this.failure(eventId));
	}
}
