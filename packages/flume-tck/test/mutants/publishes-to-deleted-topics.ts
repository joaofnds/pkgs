import { Bytes, SystemClock, Topic } from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { BrokerDecorator } from "../../src/broker-decorator";

export class PublishesToDeletedTopics extends BrokerDecorator {
	constructor(private readonly healthy: FakeBroker) {
		super(healthy);
	}

	override async publish(topic: Topic, body: Bytes): Promise<void> {
		this.healthy.server.append(topic, body, new SystemClock().now().getTime());
	}
}
