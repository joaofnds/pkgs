import {
	Broker,
	Bytes,
	EventId,
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
	Topic,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class ForgetsWhileOffline extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly running: Map<string, number>,
	) {
		super(inner);
	}

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		if (this.consumersOf(topic.key()) === 0) return;

		await this.inner.publish(topic, body, eventId);
	}

	override async prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, lease, deliver, signal);
		const key = sub.topic.key();

		return {
			lifetime: prepared.lifetime,
			activate: async () => {
				await prepared.activate();
				this.running.set(key, this.consumersOf(key) + 1);
			},
			stop: async () => {
				this.running.set(key, this.consumersOf(key) - 1);
				await prepared.stop();
			},
		};
	}

	private consumersOf(topicKey: string): number {
		return this.running.get(topicKey) ?? 0;
	}
}
