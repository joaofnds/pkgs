import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function ackSettlesNothing(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => altered(msg, { ack: async () => {} }),
	});
}
