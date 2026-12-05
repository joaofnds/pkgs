import { PreparedConsumer, Subscription } from "@joaofnds/flume";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class RejectionAcknowledges extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			(msg) => deliver(msg).catch(() => msg.ack()),
			signal,
		);
	}
}
