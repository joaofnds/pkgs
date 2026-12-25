import {
	ConsumerTerms,
	PreparedConsumer,
	Subscription,
} from "@joaofnds/flume/adapter";
import {
	altered,
	BrokerDecorator,
	Deliver,
} from "@joaofnds/flume-test-support";

export class NackReachesSibling extends BrokerDecorator {
	private readonly consumers: {
		readonly sub: Subscription;
		readonly deliver: Deliver;
	}[] = [];

	override prepare(
		sub: Subscription,
		terms: ConsumerTerms,
		deliver: Deliver,
		signal: AbortSignal,
	): Promise<PreparedConsumer> {
		this.consumers.push({ sub, deliver });
		return this.inner.prepare(
			sub,
			terms,
			(msg) =>
				deliver(
					altered(msg, {
						nack: async (delayMs) => {
							const hold = await msg.nack(delayMs);

							await Promise.all(
								this.siblings(sub).map((sibling) =>
									sibling.deliver(
										altered(msg, {
											ack: async () => {},
											nack: async () => "held",
										}),
									),
								),
							);

							return hold;
						},
					}),
				),
			signal,
		);
	}

	private siblings(sub: Subscription) {
		return this.consumers.filter(
			(consumer) =>
				consumer.sub.topic.equals(sub.topic) && consumer.sub.name !== sub.name,
		);
	}
}
