import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

/** Delivers the first message after each park with the subscription's attempts spent, as one held back while parking was busy. */
export class SpendsAttemptsBehindParks extends BrokerDecorator {
	private parkedSinceLastDelivery = false;

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) => {
				const spent = this.parkedSinceLastDelivery ? sub.retry.maxAttempts : 0;

				this.parkedSinceLastDelivery = false;

				return deliver(
					altered(msg, {
						deliveryCount: msg.deliveryCount + spent,
						park: async (destination, frame, signal) => {
							const hold = await msg.park(destination, frame, signal);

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
