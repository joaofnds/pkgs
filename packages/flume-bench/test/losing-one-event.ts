import { BrokerFactory } from "@joaofnds/flume";
import { TappedBroker } from "@joaofnds/flume-test-support";

export function losingOneEvent(factory: BrokerFactory): BrokerFactory {
	let lost = false;

	return (instance) =>
		new TappedBroker(factory(instance), {
			publish: async (send) => {
				if (lost) return send();

				lost = true;
			},
		});
}
