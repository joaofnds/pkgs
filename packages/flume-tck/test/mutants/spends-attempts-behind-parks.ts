import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

/** Delivers the first message after each park with the subscription's attempts spent, as one held back while parking was busy. */
export class SpendsAttemptsBehindParks extends BrokerDecorator {
	private parkedSinceLastDelivery = false;

	override prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			lease,
			(msg) => {
				const spent = this.parkedSinceLastDelivery ? sub.retry.maxAttempts : 0;
				this.parkedSinceLastDelivery = false;

				return deliver(
					altered(msg, {
						deliveryCount: msg.deliveryCount + spent,
						park: async (destination, frame) => {
							const hold = await msg.park(destination, frame);

							this.parkedSinceLastDelivery = true;
							return hold;
						},
					}),
				);
			},
			signal,
		);
	}
}
