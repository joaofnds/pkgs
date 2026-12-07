import {
	activateConsumer,
	Broker,
	Bytes,
	ConsumerTerms,
	DeliveredMessage,
	EventId,
	MemoryUse,
	ParkingStore,
	PreparedConsumer,
	RetentionSweep,
	RunningConsumer,
	Subscription,
	Topic,
	TopologyStore,
} from "@joaofnds/flume";

export type Deliver = (msg: DeliveredMessage) => Promise<void>;

export class BrokerDecorator implements Broker {
	constructor(protected readonly inner: Broker) {}

	get connected(): boolean {
		return this.inner.connected;
	}

	get memory(): MemoryUse | undefined {
		return this.inner.memory;
	}

	connect(signal: AbortSignal): Promise<void> {
		return this.inner.connect(signal);
	}

	get topology(): TopologyStore {
		return this.inner.topology;
	}

	get parking(): ParkingStore {
		return this.inner.parking;
	}

	get retention(): RetentionSweep {
		return this.inner.retention;
	}

	close(signal: AbortSignal): Promise<void> {
		return this.inner.close(signal);
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		return this.inner.publish(topic, body, eventId);
	}

	async consume(sub: Subscription, deliver: Deliver): Promise<RunningConsumer> {
		return activateConsumer(
			await this.prepare(
				sub,
				{ leaseMs: sub.leaseMs, removesAcknowledged: false },
				deliver,
			),
		);
	}

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, terms, deliver, signal);
	}
}
