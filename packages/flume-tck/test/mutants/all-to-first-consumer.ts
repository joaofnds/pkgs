import {
	Broker,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class AllToFirstConsumer extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly first: Map<string, Deliver>,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const first = this.first.get(sub.key());
		if (first === undefined) {
			this.first.set(sub.key(), deliver);
			return this.inner.prepare(sub, terms, deliver, signal);
		}

		return this.inner.prepare(sub, terms, (msg) => first(msg), signal);
	}
}
