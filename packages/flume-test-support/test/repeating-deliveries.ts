import { BrokerFactory } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

const DELIVERIES = 3;

export function repeatingDeliveries(
	factory: BrokerFactory,
	repeating: () => boolean,
): BrokerFactory {
	return (instance) =>
		tappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				overridingSettlements(message, {
					ack: async () => {
						if (repeating() && message.deliveryCount < DELIVERIES)
							await message.nack(0);
						else await message.ack();
					},
				}),
		});
}
