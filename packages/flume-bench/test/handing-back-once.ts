import { BrokerFactory } from "@joaofnds/flume";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function handingBackOnce(factory: BrokerFactory): BrokerFactory {
	let handedBack = false;

	return (instance) =>
		new TappedBroker(factory(instance), {
			delivered: (_sub, message) =>
				altered(message, {
					ack: async () => {
						if (handedBack) return message.ack();

						handedBack = true;
						await message.nack(0);
					},
				}),
		});
}
