import { BrokerFactory, Subscription } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

export function droppingAcknowledgements(
	factory: BrokerFactory,
	drops: (sub: Subscription) => boolean,
): BrokerFactory {
	return (instance) =>
		tappedBroker(factory(instance), {
			delivered: (sub, message) =>
				drops(sub)
					? overridingSettlements(message, { ack: async () => {} })
					: message,
		});
}
