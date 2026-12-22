import { Bytes, Topic } from "@joaofnds/flume";
import { FakeBroker, FakeServer } from "@joaofnds/flume/testing";
import { ForwardingBroker } from "./forwarding-broker";

export class StoringReplyLosingBroker extends ForwardingBroker {
	constructor(
		inner: FakeBroker,
		private readonly server: FakeServer,
		private readonly lostReply: Error,
	) {
		super(inner);
	}

	async publish(topic: Topic, body: Bytes): Promise<void> {
		this.server.record(topic, body);
		throw this.lostReply;
	}
}
