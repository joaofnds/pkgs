import {
	type Consumer,
	ConsumerLifetime,
	type ConsumerTerms,
	type DeliveredMessage,
	type PreparedConsumer,
	Subscription,
} from "../adapter";

export class CallbackConsumer implements Consumer {
	private deliver?: (msg: DeliveredMessage) => Promise<void>;

	async prepare(
		_sub: Subscription,
		_terms: ConsumerTerms,
		deliver: (msg: DeliveredMessage) => Promise<void>,
	): Promise<PreparedConsumer> {
		this.deliver = deliver;
		return {
			lifetime: new ConsumerLifetime("running"),
			async activate() {},
			async stop() {},
		};
	}

	receive(msg: DeliveredMessage): Promise<void> {
		if (!this.deliver) throw new Error("consumer has not been prepared");

		return this.deliver(msg);
	}
}
