import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { consumerTerms } from "@joaofnds/flume/adapter/testing";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class RunsPastItsSlots extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const unlimited = consumerTerms(
			new Subscription({ ...sub, slots: Number.MAX_SAFE_INTEGER }),
		);
		const { leaseMs, removesAcknowledged } = terms;

		return this.inner.prepare(
			sub,
			{ slots: unlimited.slots, leaseMs, removesAcknowledged },
			deliver,
			signal,
		);
	}
}
