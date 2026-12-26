import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

export function answersHeldWhenFenced(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, {
				extend: async () => {
					await msg.extend();
					return "held";
				},
				nack: async (delayMs) => {
					await msg.nack(delayMs);
					return "held";
				},
			}),
	});
}
