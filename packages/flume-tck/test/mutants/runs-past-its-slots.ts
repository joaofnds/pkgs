import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class RunsPastItsSlots extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const unbounded: Subscription = Object.create(sub, {
			slots: { value: Number.MAX_SAFE_INTEGER },
		});

		return this.inner.prepare(unbounded, terms, deliver, signal);
	}
}
