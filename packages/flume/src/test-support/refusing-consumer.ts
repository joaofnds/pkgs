import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../adapter";

export class RefusingConsumer implements Consumer {
	readonly prepared: PreparedConsumer[] = [];

	constructor(
		private readonly inner: Consumer,
		private readonly refusals: Readonly<Record<string, Error>>,
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const refusal = this.refusals[sub.name];
		if (refusal !== undefined) throw refusal;

		const prepared = await this.inner.prepare(sub, terms, deliver, signal);

		this.prepared.push(prepared);

		return prepared;
	}
}
