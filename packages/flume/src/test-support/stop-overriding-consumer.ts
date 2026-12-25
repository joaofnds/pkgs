import {
	type Consumer,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../adapter";

export class StopOverridingConsumer implements Consumer {
	constructor(
		private readonly inner: Consumer,
		private readonly stops: ReadonlyMap<string, () => Promise<void>>,
	) {}

	async prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		const running = await this.inner.prepare(sub, terms, deliver, signal);
		const stop = this.stops.get(sub.name);
		if (!stop) return running;

		return {
			lifetime: running.lifetime,
			activate: () => running.activate(),
			stop,
		};
	}
}
