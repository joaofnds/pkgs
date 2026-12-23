import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../index";

export class AlteringDeliveries implements Consumer {
	constructor(
		private readonly inner: Consumer,
		private readonly alteration: Partial<DeliveredMessage>,
	) {}

	prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		return this.inner.prepare(
			sub,
			terms,
			(msg) => deliver(Object.assign(msg, this.alteration)),
			signal,
		);
	}
}
