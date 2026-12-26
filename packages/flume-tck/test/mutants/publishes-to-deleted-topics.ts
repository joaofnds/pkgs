import { Bytes, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { FakeBroker } from "@joaofnds/flume/testing";

export class PublishesToDeletedTopics extends BrokerDecorator {
	constructor(private readonly healthy: FakeBroker) {
		super(healthy);
	}

	override async publish(topic: Topic, body: Bytes): Promise<void> {
		this.healthy.server.append(
			topic,
			body,
			this.healthy.instance.clock.now().getTime(),
		);
	}
}
