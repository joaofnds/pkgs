import { BrokerFactory } from "@joaofnds/flume";
import { Subscription } from "@joaofnds/flume/adapter";

import { TappedBroker } from "../src/tapped-broker";

export function withholdingDeliveries(
	factory: BrokerFactory,
	withholds: (sub: Subscription) => boolean,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (sub, message) => {
				if (withholds(sub)) throw new Error("the delivery is withheld");

				return message;
			},
		});
}
