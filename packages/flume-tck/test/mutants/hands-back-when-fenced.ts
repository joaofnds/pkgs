import {
	Broker,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class HandsBackWhenFenced extends BrokerDecorator {
	constructor(
		inner: Broker,
		private readonly newest: Map<string, DeliveredMessage>,
	) {
		super(inner);
	}

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) => {
				this.newest.set(msg.id, msg);

				return deliver(
					altered(msg, {
						nack: async (delayMs) => {
							const hold = await msg.nack(delayMs);
							if (hold === "fenced")
								await this.newest.get(msg.id)?.nack(delayMs);

							return hold;
						},
					}),
				);
			},
			signal,
		);
	}
}
