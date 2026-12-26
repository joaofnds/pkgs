import { Broker } from "@joaofnds/flume/adapter";

import { altered } from "../src/altered";
import { TappedBroker } from "../src/tapped-broker";

export function parkingFenced(inner: Broker): Broker {
	return new TappedBroker(inner, {
		delivered: (_sub, message) =>
			altered(message, { park: async () => "fenced" }),
	});
}
