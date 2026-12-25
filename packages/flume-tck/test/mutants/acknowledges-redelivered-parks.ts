import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function acknowledgesRedeliveredParks(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, {
				park: async (frame, signal) => {
					if (msg.deliveryCount === 1) return msg.park(frame, signal);

					await msg.ack();

					return "held";
				},
			}),
	});
}
