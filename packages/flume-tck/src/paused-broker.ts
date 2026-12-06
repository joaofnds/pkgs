import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "./broker-decorator";

export class PausedBroker extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly pause: (msg: DeliveredMessage) => DeliveredMessage,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		lease: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			lease,
			(msg) => deliver(this.pause(msg)),
			signal,
		);
	}
}
