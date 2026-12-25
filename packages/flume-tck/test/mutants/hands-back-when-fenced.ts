import { Broker, DeliveredMessage } from "@joaofnds/flume/adapter";
import { altered, TappedBroker } from "@joaofnds/flume-test-support";

export function handsBackWhenFenced(
	healthy: Broker,
	newest: Map<string, DeliveredMessage>,
): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) => {
			newest.set(msg.id, msg);
			return altered(msg, {
				nack: async (delayMs) => {
					const hold = await msg.nack(delayMs);
					if (hold === "fenced") await newest.get(msg.id)?.nack(delayMs);

					return hold;
				},
			});
		},
	});
}
