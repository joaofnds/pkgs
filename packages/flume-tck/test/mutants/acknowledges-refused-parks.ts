import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class AcknowledgesRefusedParks extends BrokerDecorator {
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
							try {
								return await msg.park(destination, frame);
							} catch (refusal) {
								await msg.ack();
								throw refusal;
							}
						},
					}),
				),
			signal,
		);
	}
}
