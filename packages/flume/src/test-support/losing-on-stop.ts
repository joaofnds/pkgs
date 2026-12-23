import { Subscription } from "../domain/subscription";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { FakeBroker } from "../testing/fake-broker";
import { endAsLost } from "./end-as-lost";

export class LosingOnStop implements Consumer {
	constructor(private readonly broker: FakeBroker) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.broker.prepare(sub, terms, deliver, signal);

		return {
			lifetime: prepared.lifetime,
			activate: () => prepared.activate(),
			stop: async () => {
				endAsLost(this.broker, sub);
				await prepared.stop();
			},
		};
	}
}
