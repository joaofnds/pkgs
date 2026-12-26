import { BrokerFactory } from "@joaofnds/flume";

import { altered } from "../src/altered";
import { TappedBroker } from "../src/tapped-broker";

export function withholdingAnswers(
	factory: BrokerFactory,
	maybeWithheld: () => Promise<void> | undefined,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				altered(message, {
					ack: async () => {
						await message.ack();
						await maybeWithheld();
					},
				}),
			publish: async (send) => {
				await send();
				await maybeWithheld();
			},
		});
}
