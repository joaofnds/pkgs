import { Broker } from "@joaofnds/flume";
import { TappedBroker } from "@joaofnds/flume-test-support";

export function rejectionAcknowledges(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		handling: (msg, handle) => handle().catch(() => msg.ack()),
	});
}
