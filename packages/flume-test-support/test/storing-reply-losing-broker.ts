import { Bytes, Topic } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";

import { BrokerDecorator } from "../src/broker-decorator";

export class StoringReplyLosingBroker extends BrokerDecorator {
	constructor(
		inner: FakeBroker,
		private readonly server: FakeServer,
		private readonly lostReply: Error,
	) {
		super(inner);
	}

	override async publish(topic: Topic, body: Bytes): Promise<void> {
		this.server.state.record(topic, body);
		throw this.lostReply;
	}
}
