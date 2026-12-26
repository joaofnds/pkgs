import { BrokerFactory } from "@joaofnds/flume";

import { altered } from "../src/altered";
import { TappedBroker } from "../src/tapped-broker";

const DELIVERIES = 3;

export function repeatingDeliveries(
	factory: BrokerFactory,
	repeating: () => boolean,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				altered(message, {
					ack: async () => {
						if (repeating() && message.deliveryCount < DELIVERIES) {
							await message.nack(0);
						} else {
							await message.ack();
						}
					},
				}),
		});
}
