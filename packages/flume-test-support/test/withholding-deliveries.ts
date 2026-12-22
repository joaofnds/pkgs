import { BrokerFactory, Subscription } from "@joaofnds/flume";
import { tappedBroker } from "../src/tapped-broker";

/** The broker `factory` builds, except that while `withholds` picks a subscription no delivery reaches its consumer, as when a client reads connected and never reads its events. */
export function withholdingDeliveries(
	factory: BrokerFactory,
	withholds: (sub: Subscription) => boolean,
): BrokerFactory {
	return (instance) =>
		tappedBroker(factory(instance), {
			delivered: (sub, message) => {
				if (withholds(sub)) throw new Error("the delivery is withheld");

				return message;
			},
		});
}
