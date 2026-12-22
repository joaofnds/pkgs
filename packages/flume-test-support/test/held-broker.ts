import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { ForwardingBroker } from "./forwarding-broker";

export class HeldBroker extends ForwardingBroker {
	private readonly gate = Promise.withResolvers<void>();

	async publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		await this.gate.promise;
		await this.inner.publish(topic, body, eventId);
	}

	release(): void {
		this.gate.resolve();
	}
}
