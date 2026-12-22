import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { ForwardingBroker } from "./forwarding-broker";

export class RefusingBroker extends ForwardingBroker {
	constructor(
		inner: FakeBroker,
		private readonly failure: (eventId: EventId) => Error,
	) {
		super(inner);
	}

	publish(_topic: Topic, _body: Bytes, eventId: EventId): Promise<void> {
		return Promise.reject(this.failure(eventId));
	}
}
