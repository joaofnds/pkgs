import { BrokerFactory, Clock } from "@joaofnds/flume";

import { altered } from "../src/altered";
import { elapsed } from "../src/elapsed";
import { TappedBroker } from "../src/tapped-broker";

export function acknowledgingAfter(
	delayMs: number,
	factory: BrokerFactory,
	clock: Clock,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				altered(message, {
					ack: async () => {
						await elapsed(delayMs, clock);
						await message.ack();
					},
				}),
		});
}
