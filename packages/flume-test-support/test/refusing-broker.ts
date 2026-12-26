import { Bytes, EmittedEvent, EventId, Topic } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";

import { BrokerDecorator } from "../src/broker-decorator";

export class RefusingBroker extends BrokerDecorator {
	constructor(
		inner: FakeBroker,
		private readonly failure: (event: EmittedEvent) => Error,
	) {
		super(inner);
	}

	override publish(
		topic: Topic,
		_body: Bytes,
		eventId: EventId,
	): Promise<void> {
		return Promise.reject(this.failure({ topic, eventId }));
	}
}
