import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class AcknowledgesRefusedParks extends BrokerDecorator {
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
						park: async (destination, frame, signal) => {
							try {
								return await msg.park(destination, frame, signal);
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
