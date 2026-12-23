import {
	type Consumer,
	ConsumerLifetime,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../index";

export class LifetimeOverridingConsumer implements Consumer {
	readonly lifetime = new ConsumerLifetime("running");

	constructor(private readonly inner: Consumer) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const prepared = await this.inner.prepare(sub, terms, deliver, signal);

		return {
			lifetime: this.lifetime,
			activate: () => prepared.activate(),
			stop: () => prepared.stop(),
		};
	}
}
