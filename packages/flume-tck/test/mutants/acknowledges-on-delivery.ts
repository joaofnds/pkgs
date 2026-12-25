import { Broker } from "@joaofnds/flume/adapter";
import { TappedBroker } from "@joaofnds/flume-test-support";

export function acknowledgesOnDelivery(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		handling: async (msg, handle) => {
			await msg.ack();
			await handle();
		},
	});
}
