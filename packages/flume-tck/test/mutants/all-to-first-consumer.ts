import { Broker, PreparedConsumer, Subscription } from "@joaofnds/flume";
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
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const first = this.first.get(sub.key());
		if (first === undefined) {
			this.first.set(sub.key(), deliver);
			return this.inner.prepare(sub, deliver, signal);
		}

		return this.inner.prepare(sub, (msg) => first(msg), signal);
	}
}
