import {
	PreparedConsumer,
	SettlementUnconfirmedError,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class RefusesAcknowledgementOnceFenced extends BrokerDecorator {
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
				let fenced = false;
				return deliver(
					altered(msg, {
						extend: async () => {
							const hold = await msg.extend();
							fenced ||= hold === "fenced";
							return hold;
						},
						ack: async () => {
							if (fenced) throw new SettlementUnconfirmedError();
							await msg.ack();
						},
					}),
				);
			},
			signal,
		);
	}
}
