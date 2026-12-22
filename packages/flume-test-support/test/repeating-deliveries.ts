import { BrokerFactory } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

const DELIVERIES = 3;

/** The broker `factory` builds, except that while `repeating` returns true it confirms an acknowledgement it does not take, and delivers the event again at once, until its third delivery. */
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
