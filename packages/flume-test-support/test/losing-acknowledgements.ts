import { BrokerFactory, SettlementUnconfirmedError } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

/** The broker `factory` builds, except that while `losing` returns true each acknowledgement is lost on its way and fails as unconfirmed. */
export function losingAcknowledgements(
	factory: BrokerFactory,
	losing: () => boolean,
): BrokerFactory {
	return (instance) =>
		tappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				overridingSettlements(message, {
					ack: async () => {
						if (losing()) throw new SettlementUnconfirmedError();

						await message.ack();
					},
				}),
		});
}
