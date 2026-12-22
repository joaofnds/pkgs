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
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, terms, (message) =>
			deliver(new RelabelledMessage(message, this.instanceId)),
		);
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
