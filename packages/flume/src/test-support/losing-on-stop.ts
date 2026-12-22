import { Subscription } from "../domain/subscription";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";
import { FakeBroker } from "../testing/fake-broker";

/** Prepares consumers as the broker does, except that stopping one first loses its position, as a read in flight sees a broadcast position the stop deletes. */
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
				this.broker.lose((lost) => lost.key() === sub.key());
				await prepared.stop();
			},
		};
	}
}
