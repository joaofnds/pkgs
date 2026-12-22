import {
	activateConsumer,
	Bytes,
	ConsumerTerms,
	DeliveredMessage,
	EventId,
	PreparedConsumer,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { ForwardingBroker } from "./forwarding-broker";

export class AckOnReceiptBroker extends ForwardingBroker {
	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		return this.inner.publish(topic, body, eventId);
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, terms, async (message) => {
			await message.ack();
			await deliver(message);
		});
	}

	override async consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return activateConsumer(
			await this.prepare(
				sub,
				{ leaseMs: sub.leaseMs, removesAcknowledged: false },
				deliver,
			),
		);
	}
}
