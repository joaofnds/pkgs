import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class DropsAcknowledgementOnceFenced extends BrokerDecorator {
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
				let fenced = false;
				return deliver(
					altered(msg, {
						extend: async () => {
							const hold = await msg.extend();

							fenced ||= hold === "fenced";

							return hold;
						},
						ack: async () => {
							if (!fenced) await msg.ack();
						},
					}),
				);
			},
			signal,
		);
	}
}
