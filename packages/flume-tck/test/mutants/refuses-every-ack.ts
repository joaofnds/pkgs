import {
	ConsumerTerms,
	PreparedConsumer,
	SettlementUnconfirmedError,
	Subscription,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class RefusesEveryAck extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) =>
				deliver(
					altered(msg, {
						ack: async () => {
							throw new SettlementUnconfirmedError();
						},
					}),
				),
			signal,
		);
	}
}
