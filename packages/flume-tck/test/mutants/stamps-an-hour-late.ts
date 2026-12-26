import { altered, TappedBroker } from "@joaofnds/flume-test-support";
import { Broker } from "@joaofnds/flume/adapter";

import { HOUR_MS } from "../../src/hour";

export function stampsAnHourLate(healthy: Broker): Broker {
	return new TappedBroker(healthy, {
		delivered: (_sub, msg) =>
			altered(msg, { storedAtServerMs: msg.storedAtServerMs + HOUR_MS }),
	});
}
