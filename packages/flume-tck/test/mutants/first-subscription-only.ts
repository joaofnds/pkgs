import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class FirstSubscriptionOnly extends BrokerDecorator {
	private readonly first = new Map<string, string>();

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		if (!this.first.has(sub.topic.name)) {
			this.first.set(sub.topic.name, sub.key());
		}
		const served = this.first.get(sub.topic.name) === sub.key();

		return this.inner.prepare(
			sub,
			terms,
			(msg) => (served ? deliver(msg) : msg.ack()),
			signal,
		);
	}
}
