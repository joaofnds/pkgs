import { BrokerFactory } from "@joaofnds/flume";

import { altered } from "../src/altered";
import { TappedBroker } from "../src/tapped-broker";

export function acknowledgingOnceRedelivered(
	factory: BrokerFactory,
	{
		subscription,
		messageId,
		redelivered,
	}: {
		readonly subscription: string;
		readonly messageId: string;
		readonly redelivered: PromiseWithResolvers<string>;
	},
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (sub, message) => {
				if (sub.name !== subscription) return message;

				if (message.deliveryCount > 1) redelivered.resolve(message.id);

				if (message.id !== messageId) return message;

				return altered(message, {
					ack: async () => {
						await redelivered.promise;
						await message.ack();
					},
				});
			},
		});
}
