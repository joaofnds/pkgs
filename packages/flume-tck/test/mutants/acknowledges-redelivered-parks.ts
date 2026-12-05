import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class AcknowledgesRedeliveredParks extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			lease,
			(msg) =>
				deliver(
					altered(msg, {
						park: async (destination, frame) => {
							if (msg.deliveryCount === 1) return msg.park(destination, frame);

							await msg.ack();
							return "held";
						},
					}),
				),
			signal,
		);
	}
}
