import { ConsumerTerms, PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class CountsOnlyDeliveriesItReceives extends BrokerDecorator {
	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const received = new Map<string, number>();
		return this.inner.prepare(
			sub,
			terms,
			(msg) => {
				const deliveryCount = (received.get(msg.id) ?? 0) + 1;

				received.set(msg.id, deliveryCount);

				return deliver(altered(msg, { deliveryCount }));
			},
			signal,
		);
	}
}
