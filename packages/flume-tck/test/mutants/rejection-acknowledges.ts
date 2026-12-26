import { TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function rejectionAcknowledges(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		handling: (msg, handle) => handle().catch(() => msg.ack()),
	});
}
