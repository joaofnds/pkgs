import { Broker } from "@joaofnds/flume/adapter";
import { TappedBroker } from "@joaofnds/flume-test-support";

export function rejectionAcknowledges(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		handling: (msg, handle) => handle().catch(() => msg.ack()),
	});
}
