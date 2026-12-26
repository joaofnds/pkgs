import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

export class IgnoresStop extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);
		return {
			lifetime: prepared.lifetime,
			activate: () => prepared.activate(),
			stop: async () => {},
		};
	}

	override async close(): Promise<void> {}
}
