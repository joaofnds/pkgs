import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "./broker-decorator";

export class DeliveryAlteredBroker extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly alter: (msg: DeliveredMessage) => DeliveredMessage,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) => deliver(this.alter(msg)),
			signal,
		);
	}
}
