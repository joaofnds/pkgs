import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class FirstSubscriptionOnly extends BrokerDecorator {
	private readonly first = new Map<string, string>();

	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		if (!this.first.has(sub.topic.key()))
			this.first.set(sub.topic.key(), sub.key());
		const served = this.first.get(sub.topic.key()) === sub.key();

		return this.inner.prepare(
			sub,
			lease,
			(msg) => (served ? deliver(msg) : msg.ack()),
			signal,
		);
	}
}
