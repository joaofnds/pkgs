import {
	ConsumerTerms,
	PreparedConsumer,
	SettlementUnconfirmedError,
	Subscription,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

/** Refuses the acknowledgement of a delivery once its message has been delivered again, as a broker that settles only the latest delivery would. */
export class AcksOnlyTheLatestDelivery extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const latest = new Map<string, number>();
		return this.inner.prepare(
			sub,
			terms,
			(msg) => {
				const delivery = (latest.get(msg.id) ?? 0) + 1;
				latest.set(msg.id, delivery);
				return deliver(
					altered(msg, {
						ack: async () => {
							if (latest.get(msg.id) !== delivery)
								throw new SettlementUnconfirmedError();
							await msg.ack();
						},
					}),
				);
			},
			signal,
		);
	}
}
