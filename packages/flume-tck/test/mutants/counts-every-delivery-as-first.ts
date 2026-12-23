import { Broker } from "@joaofnds/flume";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function countsEveryDeliveryAsFirst(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => altered(msg, { deliveryCount: 1 }),
	});
}
