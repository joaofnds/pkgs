import { PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class NackAcknowledges extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			(msg) =>
				deliver(
					altered(msg, {
						nack: async () => {
							await msg.ack();
							return "held";
						},
					}),
				),
			signal,
		);
	}
}
