import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function deliversFrame(
	frame: () => Uint8Array,
): (healthy: Broker) => Broker {
	return (healthy) =>
		new TappedBroker(healthy, {
			delivered: (_sub, msg) => altered(msg, { body: frame() }),
		});
}
