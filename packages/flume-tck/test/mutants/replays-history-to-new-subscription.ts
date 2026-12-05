import {
	Bytes,
	EventId,
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
	Topic,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

interface Published {
	readonly topic: Topic;
	readonly body: Bytes;
	readonly eventId: EventId;
}

export class ReplaysHistoryToNewSubscription extends BrokerDecorator {
	private readonly history: Published[] = [];
	private readonly started = new Set<string>();

	override async publish(
		topic: Topic,
		body: Bytes,
		eventId: EventId,
	): Promise<void> {
		this.history.push({ topic, body, eventId });
		await this.inner.publish(topic, body, eventId);
	}

	override async prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, lease, deliver, signal);

		return {
			lifetime: prepared.lifetime,
			activate: async () => {
				await prepared.activate();
				if (this.started.has(sub.key())) return;

				this.started.add(sub.key());
				for (const earlier of this.history.filter((p) =>
					p.topic.equals(sub.topic),
				))
					await this.inner.publish(
						earlier.topic,
						earlier.body,
						earlier.eventId,
					);
			},
			stop: () => prepared.stop(),
		};
	}
}
