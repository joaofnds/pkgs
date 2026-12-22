import { Subscription } from "../domain/subscription";
import {
	Consumer,
	ConsumerTerms,
	DeliveredMessage,
	PreparedConsumer,
} from "../ports/consumer";

/** Prepares the first consumer as `inner` does, and every later one as `alter` changes it. */
export class AlteringLaterConsumers implements Consumer {
	private prepared = 0;

	constructor(
		private readonly inner: Consumer,
		private readonly alter: (prepared: PreparedConsumer) => PreparedConsumer,
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);
		this.prepared += 1;

		return this.prepared === 1 ? prepared : this.alter(prepared);
	}
}
