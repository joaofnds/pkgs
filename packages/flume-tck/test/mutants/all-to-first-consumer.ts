import {
	Broker,
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class AllToFirstConsumer extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly first: Map<string, Deliver>,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const first = this.first.get(sub.key());
		if (first === undefined) {
			this.first.set(sub.key(), deliver);
			return this.inner.prepare(sub, lease, deliver, signal);
		}

		return this.inner.prepare(sub, lease, (msg) => first(msg), signal);
	}
}
