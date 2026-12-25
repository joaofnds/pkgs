import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function countsFreshAsRedelivery(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, { deliveryCount: msg.deliveryCount + 1 }),
	});
}
