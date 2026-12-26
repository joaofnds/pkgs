import { TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function acknowledgesOnDelivery(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		handling: async (msg, handle) => {
			await msg.ack();
			await handle();
		},
	});
}
