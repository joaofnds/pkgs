import { PreparedConsumer, Subscription } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "./broker-decorator";

export class AllToFirstConsumer extends BrokerDecorator {
	private readonly first = new Map<string, Deliver>();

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
