import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function countsOnlyDeliveriesItReceives(healthy: Broker): Broker {
	const received = new Map<string, number>();
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => {
			const earlier = received.get(msg.id);
			const deliveryCount = earlier === undefined ? 1 : earlier + 1;

			received.set(msg.id, deliveryCount);

			return altered(msg, { deliveryCount });
		},
	});
}
