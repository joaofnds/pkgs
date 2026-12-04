import {
	activateConsumer,
	Broker,
	Bytes,
	DeliveredMessage,
	EventId,
	PreparedConsumer,
	RunningConsumer,
	Subscription,
	Topic,
} from "@joaofnds/flume";

export type Deliver = (msg: DeliveredMessage) => Promise<void>;

export class BrokerDecorator implements Broker {
	constructor(protected readonly inner: Broker) {}

	get lifetime() {
		return this.inner.lifetime;
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		return this.inner.publish(topic, body, eventId);
	}

	async consume(sub: Subscription, deliver: Deliver): Promise<RunningConsumer> {
		return activateConsumer(await this.prepare(sub, deliver));
	}

	prepare(
		sub: Subscription,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, deliver, signal);
	}
}
