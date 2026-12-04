import { EventId } from "../domain/event-id";
import { Subscription } from "../domain/subscription";
import { Topic } from "../domain/topic";
import { Bytes } from "../ports/codec";
import {
	Broker,
	DeliveredMessage,
	PreparedConsumer,
	RunningConsumer,
} from "../ports/consumer";
import { FlumeInstance } from "../ports/flume-instance";
import { FakeBroker } from "../testing/fake-broker";

export class RecordingBroker implements Broker {
	readonly calls: string[] = [];
	readonly attached: FlumeInstance[] = [];
	private readonly broker = new FakeBroker();

	get lifetime() {
		return this.broker.lifetime;
	}

	attach(instance: FlumeInstance): void {
		this.calls.push("attach");
		this.attached.push(instance);
		this.broker.attach(instance);
	}

	publish(topic: Topic, body: Bytes, eventId: EventId): Promise<void> {
		this.calls.push("publish");
		return this.broker.publish(topic, body, eventId);
	}

	prepare(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		this.calls.push("prepare");
		return this.broker.prepare(sub, deliver);
	}

	consume(
		sub: Subscription,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<RunningConsumer> {
		this.calls.push("consume");
		return this.broker.consume(sub, deliver);
	}
}
