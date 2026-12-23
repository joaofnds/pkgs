import { Broker } from "@joaofnds/flume";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function extendsNothing(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => altered(msg, { extend: async () => "held" }),
	});
}
