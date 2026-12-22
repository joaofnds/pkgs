import { BrokerFactory, Subscription } from "@joaofnds/flume";
import { overridingSettlements } from "../src/overriding-settlements";
import { tappedBroker } from "../src/tapped-broker";

/** The broker `factory` builds, except that it confirms each acknowledgement of a subscription `drops` picks without taking it, as a client does that resolves before the server answers. */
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
