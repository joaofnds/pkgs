import { BrokerFactory, Subscription } from "@joaofnds/flume";
import { altered } from "../src/altered";
import { TappedBroker } from "../src/tapped-broker";

export function droppingAcknowledgements(
	factory: BrokerFactory,
	drops: (sub: Subscription) => boolean,
): BrokerFactory {
	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (sub, message) =>
				drops(sub) ? altered(message, { ack: async () => {} }) : message,
		});
}
