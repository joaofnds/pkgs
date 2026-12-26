import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function countsEveryDeliveryAsFirst(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => altered(msg, { deliveryCount: 1 }),
	});
}
