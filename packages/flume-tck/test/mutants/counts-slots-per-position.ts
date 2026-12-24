import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { consumerTerms } from "@joaofnds/flume/testing";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class CountsSlotsPerPosition extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const { slots } = consumerTerms(sub);
		const { leaseMs, removesAcknowledged } = terms;

		return this.inner.prepare(
			sub,
			{ slots, leaseMs, removesAcknowledged },
			deliver,
			signal,
		);
	}
}
