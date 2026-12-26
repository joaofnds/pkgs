import { Bytes, EventId, Topic } from "@joaofnds/flume";

import { BrokerDecorator } from "../src/broker-decorator";

export class HeldBroker extends BrokerDecorator {
	private readonly gate = Promise.withResolvers<void>();

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		await this.gate.promise;
		await this.inner.publish(topic, body, eventId);
	}

	release(): void {
		this.gate.resolve();
	}
}
