import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function spendsAttemptsBehindParks(healthy: Broker): Broker {
	let parkedSinceLastDelivery = false;
	return new TappedBroker(healthy, {
		delivered: (sub, msg) => {
			const spent = parkedSinceLastDelivery ? sub.retry.maxAttempts : 0;

			parkedSinceLastDelivery = false;

			return altered(msg, {
				deliveryCount: msg.deliveryCount + spent,
				park: async (frame, signal) => {
					const hold = await msg.park(frame, signal);

					parkedSinceLastDelivery = true;

					return hold;
				},
			});
		},
	});
}
