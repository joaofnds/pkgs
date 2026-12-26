import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function deliversFrame(
	frame: () => Uint8Array,
): (healthy: Broker) => Broker {
	return (healthy) =>
		new TappedBroker(healthy, {
			delivered: (_sub, msg) => altered(msg, { body: frame() }),
		});
}
