import { BrokerFactory } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

/** Keeps the acknowledgement of one message from the broker until it delivers a message of the same subscription again, whose id settles `redelivered`. */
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
		tappedBroker(factory(instance), {
			delivered: (sub, message) => {
				if (sub.name !== subscription) return message;

				if (message.deliveryCount > 1) redelivered.resolve(message.id);

				if (message.id !== messageId) return message;

				return overridingSettlements(message, {
					ack: async () => {
						await redelivered.promise;
						await message.ack();
					},
				});
			},
		});
}
