import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class RejectionAcknowledges extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) => deliver(msg).catch(() => msg.ack()),
			signal,
		);
	}
}
