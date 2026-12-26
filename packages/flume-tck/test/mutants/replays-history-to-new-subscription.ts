import { Bytes, EventId, Topic } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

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
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);
		return {
			lifetime: prepared.lifetime,
			activate: async () => {
				await prepared.activate();

				if (this.started.has(sub.key())) return;

				this.started.add(sub.key());

				for (const earlier of this.history.filter((p) =>
					p.topic.equals(sub.topic),
				)) {
					await this.inner.publish(
						earlier.topic,
						earlier.body,
						earlier.eventId,
					);
				}
			},
			stop: () => prepared.stop(),
		};
	}
}
