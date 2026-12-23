import {
	ConsumerTerms,
	PreparedConsumer,
	SettlementUnconfirmedError,
	Subscription,
} from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class RefusesAcksOnceStopping extends BrokerDecorator {
	override async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		let stopping = false;
		const prepared = await this.inner.prepare(
			sub,
			terms,
			(msg) =>
				deliver(
					altered(msg, {
						ack: async () => {
							if (stopping) throw new SettlementUnconfirmedError();

							await msg.ack();
						},
					}),
				),
			signal,
		);

		return {
			lifetime: prepared.lifetime,
			activate: () => prepared.activate(),
			stop: () => {
				stopping = true;
				return prepared.stop();
			},
		};
	}
}
