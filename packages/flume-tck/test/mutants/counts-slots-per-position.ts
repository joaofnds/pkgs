import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import { consumerTerms } from "@joaofnds/flume/adapter/testing";
import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";

export class CountsSlotsPerPosition extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const perPosition = consumerTerms(sub);
		const { leaseMs, removesAcknowledged } = terms;

		return this.inner.prepare(
			sub,
			{ slots: perPosition.slots, leaseMs, removesAcknowledged },
			deliver,
			signal,
		);
	}
}
