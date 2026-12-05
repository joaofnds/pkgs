import {
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class AnswersHeldWhenFenced extends BrokerDecorator {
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
						extend: async () => {
							await msg.extend();
							return "held";
						},
						nack: async (delayMs) => {
							await msg.nack(delayMs);
							return "held";
						},
					}),
				),
			signal,
		);
	}
}
