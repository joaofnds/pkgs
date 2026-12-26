import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function countsFreshAsRedelivery(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, { deliveryCount: msg.deliveryCount + 1 }),
	});
}
