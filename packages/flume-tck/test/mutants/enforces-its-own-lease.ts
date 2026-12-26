import { BrokerDecorator, Deliver } from "@joaofnds/flume-test-support";
import {
	Broker,
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";

export class EnforcesItsOwnLease extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly leaseMs: number,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		{ slots, removesAcknowledged }: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			{ slots, leaseMs: this.leaseMs, removesAcknowledged },
			deliver,
			signal,
		);
	}
}
