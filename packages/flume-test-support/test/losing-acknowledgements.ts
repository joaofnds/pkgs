import { BrokerFactory, SettlementUnconfirmedError } from "@joaofnds/flume";
import { altered } from "../src/altered";
import { TappedBroker } from "../src/tapped-broker";

export function losingAcknowledgements(
	factory: BrokerFactory,
	losing: () => boolean,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				altered(message, {
					ack: async () => {
						if (losing()) throw new SettlementUnconfirmedError();

						await message.ack();
					},
				}),
		});
}
