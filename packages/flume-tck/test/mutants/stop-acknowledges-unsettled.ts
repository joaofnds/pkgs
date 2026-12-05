import {
	DeliveredMessage,
	PreparedConsumer,
	Subscription,
	SubscriptionLease,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class StopAcknowledgesUnsettled extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		lease: SubscriptionLease,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const unsettled = new Set<DeliveredMessage>();
		const settling = (msg: DeliveredMessage) =>
			altered(msg, {
				ack: () => {
					unsettled.delete(msg);
					return msg.ack();
				},
				nack: (delayMs) => {
					unsettled.delete(msg);
					return msg.nack(delayMs);
				},
			});
		const prepared = await this.inner.prepare(
			sub,
			lease,
			(msg) => {
				unsettled.add(msg);
				return deliver(settling(msg));
			},
			signal,
		);

		return {
			lifetime: prepared.lifetime,
			activate: () => prepared.activate(),
			stop: async () => {
				const abandoned = [...unsettled];
				unsettled.clear();
				await Promise.all(abandoned.map((msg) => msg.ack()));
				await prepared.stop();
			},
		};
	}
}
