import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../index";

export class StopOverridingConsumer implements Consumer {
	constructor(
		private readonly inner: Consumer,
		private readonly stops: ReadonlyMap<string, () => Promise<void>>,
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		const running = await this.inner.prepare(sub, terms, deliver);
		const stop = this.stops.get(sub.name);
		if (!stop) return running;

		return {
			lifetime: running.lifetime,
			activate: () => running.activate(),
			stop,
		};
	}
}
