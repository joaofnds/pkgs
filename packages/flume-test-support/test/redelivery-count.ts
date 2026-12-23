import { BrokerFactory } from "@joaofnds/flume";
import { tappedBroker } from "../src/tapped-broker";

export class RedeliveryCount {
	count = 0;

	through(
		factory: BrokerFactory,
		counting: () => boolean = () => true,
	): BrokerFactory {
		return (instance) =>
			tappedBroker(factory(instance), {
				delivered: (_sub, message) => {
					if (counting() && message.deliveryCount > 1) this.count += 1;

					return message;
				},
			});
	}
}
