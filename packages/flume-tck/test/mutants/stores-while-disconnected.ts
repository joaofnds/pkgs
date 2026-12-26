import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { BrokerDecorator } from "@joaofnds/flume-test-support";
import { FakeBroker } from "@joaofnds/flume/testing";

export class StoresWhileDisconnected extends BrokerDecorator {
	constructor(private readonly healthy: FakeBroker) {
		super(healthy);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		if (this.healthy.connected) return this.inner.publish(topic, body, eventId);

		this.healthy.server.append(
			topic,
			body,
			this.healthy.instance.clock.now().getTime(),
		);
	}
}
