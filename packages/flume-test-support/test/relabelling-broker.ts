import {
	Bytes,
	ConsumerTerms,
	DeliveredMessage,
	EventId,
	PreparedConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";
import { ForwardingBroker } from "./forwarding-broker";
import { RelabelledMessage } from "./relabelled-message";

export class RelabellingBroker extends ForwardingBroker {
	constructor(
		inner: FakeBroker,
		private readonly instanceId: string,
	) {
		super(inner);
	}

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
			(message) => deliver(new RelabelledMessage(message, this.instanceId)),
			signal,
		);
	}
}
