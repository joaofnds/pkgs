import { Broker } from "@joaofnds/flume/adapter";

import { TappedBroker } from "../src/tapped-broker";

export function acknowledgingOnReceipt(inner: Broker): Broker {
	return new TappedBroker(inner, {
		handling: async (message, handle) => {
			await message.ack();
			await handle();
		},
	});
}
