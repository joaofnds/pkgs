import { BrokerFactory, Subscription } from "@joaofnds/flume";
import { tappedBroker } from "../src/tapped-broker";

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
