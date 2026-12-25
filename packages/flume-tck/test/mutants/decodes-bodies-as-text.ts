import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function decodesBodiesAsText(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, {
				body: new TextEncoder().encode(new TextDecoder().decode(msg.body)),
			}),
	});
}
