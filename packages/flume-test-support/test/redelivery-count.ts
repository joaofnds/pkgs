import { BrokerFactory } from "@joaofnds/flume";
import { TappedBroker } from "../src/tapped-broker";

export class RedeliveryCount {
	count = 0;

	through(
		factory: BrokerFactory,
		counting: () => boolean = () => true,
	): BrokerFactory {
		return (instance) =>
			new TappedBroker(factory(instance), {
				delivered: (_sub, message) => {
					if (counting() && message.deliveryCount > 1) this.count += 1;

					return message;
				},
			});
	}
}
