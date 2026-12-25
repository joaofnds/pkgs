import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function dropsAcksOfRedeliveries(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, {
				ack: async () => {
					if (msg.deliveryCount === 1) await msg.ack();
				},
			}),
	});
}
