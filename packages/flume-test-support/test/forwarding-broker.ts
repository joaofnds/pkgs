import {
	Broker,
	Bytes,
	ConsumerTerms,
	DeliveredMessage,
	EventId,
	ParkingStore,
	PreparedConsumer,
	RetentionSweep,
	RunningConsumer,
	Subscription,
	Topic,
	TopologyStore,
} from "@joaofnds/flume";
import { FakeBroker } from "@joaofnds/flume/testing";

export abstract class ForwardingBroker implements Broker {
	constructor(protected readonly inner: FakeBroker) {}

	get connected(): boolean {
		return this.inner.connected;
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

	abstract publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void>;

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(sub, terms, deliver);
	}

	consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		return this.inner.consume(sub, deliver);
	}
}
