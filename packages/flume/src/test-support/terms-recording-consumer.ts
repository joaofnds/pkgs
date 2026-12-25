import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../adapter";

export class TermsRecordingConsumer implements Consumer {
	readonly prepared: ConsumerTerms[] = [];

	constructor(private readonly inner: Consumer) {}

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		this.prepared.push(terms);
		return this.inner.prepare(sub, terms, deliver, signal);
	}
}
