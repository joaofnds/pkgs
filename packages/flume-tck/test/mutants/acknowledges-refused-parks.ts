import { Broker } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function acknowledgesRefusedParks(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, {
				park: async (frame, signal) => {
					try {
						return await msg.park(frame, signal);
					} catch (refusal) {
						await msg.ack();
						throw refusal;
					}
				},
			}),
	});
}
