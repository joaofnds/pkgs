import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function handsNothingBack(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => altered(msg, { nack: async () => "held" }),
	});
}
