import { PreparedConsumer, Subscription } from "@joaofnds/flume";
import { altered } from "../../src/altered";
import { BrokerDecorator, Deliver } from "../../src/broker-decorator";

export class NackReachesSibling extends BrokerDecorator {
	private readonly consumers: { sub: Subscription; deliver: Deliver }[] = [];

	override prepare(
		sub: Subscription,
		deliver: Deliver,
		signal?: AbortSignal,
	): Promise<PreparedConsumer> {
		this.consumers.push({ sub, deliver });

		return this.inner.prepare(
			sub,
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
