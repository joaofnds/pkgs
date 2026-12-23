import {
	Bytes,
	ConsumerTerms,
	DeliveredMessage,
	EventId,
	PreparedConsumer,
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
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			async (message) => {
				await message.ack();
				await deliver(message);
			},
			signal,
		);
	}
}
